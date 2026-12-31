// 前台 CLI 自己要权限（跑命令、改文件、联网）时出的审批卡（ADR-053）。
// 卡发到这一轮的渠道，回「批/拒 短码」；看板输入框上方也出卡。五分钟没人理、这一轮停了，都按不放。
import { isVia, type Via } from '@yuan/shared';
import type { Ledger } from '../../ledger/db.ts';
import { newId } from '../../ledger/ids.ts';
import { shortCode } from '../../ledger/inbox.ts';
import type { Approver, PermitShot } from './types.ts';

export const PERMIT_TIMEOUT_MS = 5 * 60_000;

export type Permit = { id: string; short_code: string; brain: string; channel: Via; turn_id: string | null; tool: string; detail: string;
  status: 'pending' | 'approved' | 'denied' | 'expired'; reason: string | null; created_at: string; decided_at: string | null };

// 批的得是看见的那条：卡上给全文，长到一条消息放不下才切，切了要说。
const DETAIL_MAX = 3000;
function shown(detail: string): string {
  if (detail.length <= DETAIL_MAX) return detail;
  // 表情占两个编码单位，正好卡在中间就整个留到后面。
  const head = detail.slice(0, DETAIL_MAX).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}\n…（后面还有 ${detail.length - head.length} 字没显示）`;
}

const SHELL = /bash|shell|command|exec/i;
const EDIT = /edit|write|patch|file/i;
// 元自己调「先问我」的外部工具：卡上写哪台服务的哪个工具。
const MCP = /^mcp__(.+?)__(.+)$/;
/** 卡上那个动词：两家 CLI 的工具名不一样，Banz 只需要知道是哪类事。 */
export const permitVerb = (tool: string) => {
  const m = MCP.exec(tool);
  return m?.[1] === 'computer' ? '操作电脑' : m ? `用 ${m[1]}.${m[2]}` : SHELL.test(tool) ? '跑命令' : EDIT.test(tool) ? '改文件' : tool;
};

export const permitText = (p: Pick<Permit, 'short_code' | 'tool' | 'detail'>, task?: string) =>
  [...(task ? [`要你批：${permitVerb(p.tool)}`, `任务：${task}`] : [`前台要你批：${permitVerb(p.tool)}`]), `动作：${p.detail}`, `回「批 ${p.short_code}」放行，回「拒 ${p.short_code}」不放。五分钟不回就不放。`].join('\n');

export class BrainPermits {
  private readonly ledger: Ledger;
  private readonly timeoutMs: number;
  private readonly waiting = new Map<string, (d: { allow: boolean; reason: string; always?: true }) => void>();
  private readonly onChange: () => void;
  // 截图里可能有别的东西，只在等批的这几分钟留在内存里，不落盘。
  private readonly shots = new Map<string, PermitShot>();
  private readonly offers = new Map<string, string>();
  // 重启后等着的卡一律作废，所以是哪张票也只记在内存里。
  private readonly tickets = new Map<string, string>();
  constructor(ledger: Ledger, o: { timeoutMs?: number; onChange?: () => void } = {}) {
    this.ledger = ledger; this.timeoutMs = o.timeoutMs ?? PERMIT_TIMEOUT_MS; this.onChange = o.onChange ?? (() => {});
  }

  readonly approve: Approver = (ask, signal) => {
    // 停下的途中工人还可能再要一次：已经响过的信号不会再响，出了卡就没人收。
    if (signal.aborted) return Promise.resolve({ allow: false, reason: '这一轮已停止' });
    const id = newId('prm');
    const code = shortCode(this.ledger);
    const at = new Date().toISOString();
    const detail = shown(ask.detail);
    if (ask.ticketId) this.tickets.set(id, ask.ticketId);
    const db = this.ledger.db;
    db.transaction(() => {
      db.prepare("INSERT INTO brain_permissions(id,short_code,brain,channel,turn_id,tool,detail,status,created_at) VALUES (?,?,?,?,?,?,?,'pending',?)")
        .run(id, code, ask.brain, ask.channel, ask.turnId, ask.tool, detail, at);
      // 网页那边看输入框上方的卡，不经渠道发。
      // 旁聊的会话键（conv-…）不是渠道：和看板一样只在看板里问。
      if (isVia(ask.channel) && ask.channel !== 'web') this.ledger.enqueue([{ op: `brain-permit:${id}`, kind: 'channel_send',
        payload: { via: ask.channel, text: permitText({ short_code: code, tool: ask.tool, detail }, this.task(id)?.title), files: [], proactive: true, turn_id: ask.turnId } }]);
    })();
    if (ask.shot) this.shots.set(id, ask.shot);
    if (ask.always) this.offers.set(id, ask.always);
    this.onChange();
    return new Promise((resolve) => {
      const done = (d: { allow: boolean; reason: string; always?: true }) => {
        clearTimeout(timer); signal.removeEventListener('abort', stopped); this.waiting.delete(id); resolve(d);
      };
      const timer = setTimeout(() => { this.close(id, 'expired', '五分钟没回'); done({ allow: false, reason: '五分钟没等到主人批，按不放处理。不要重试或绕过。' }); }, this.timeoutMs);
      timer.unref();
      const stopped = () => { this.close(id, 'expired', '这一轮停了'); done({ allow: false, reason: '这一轮已停止' }); };
      signal.addEventListener('abort', stopped, { once: true });
      this.waiting.set(id, done);
    });
  };

  pending(): Permit[] {
    return this.ledger.db.prepare("SELECT * FROM brain_permissions WHERE status='pending' ORDER BY rowid").all() as Permit[];
  }

  shot(id: string): PermitShot | undefined { return this.shots.get(id); }
  always(id: string): string | undefined { return this.offers.get(id); }
  /** 工人要的那张卡是哪个任务的；前台自己要的没有。 */
  task(id: string): { id: string; title: string } | undefined {
    return this.ledger.db.prepare('SELECT id,title FROM tickets WHERE id=?').get(this.tickets.get(id) ?? null) as { id: string; title: string } | undefined;
  }

  /** 看板和聊天共用。返回 undefined：这张卡已经不在等了。 */
  decide(id: string, decision: 'approve' | 'always' | 'reject', actor: string): Permit | undefined {
    const allow = decision !== 'reject';
    const resolve = this.waiting.get(id);
    // 重启后表里还挂着 pending，但那一轮已经没人在等：按过期收掉。
    if (!resolve) { this.close(id, 'expired', '这一轮已经不在等了'); return undefined; }
    const reason = allow ? '主人批准了' : '主人拒绝了';
    this.close(id, allow ? 'approved' : 'denied', reason);
    this.ledger.db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)')
      .run(new Date().toISOString(), `brain_permit.${decision}`, actor, id);
    resolve({ allow, ...(decision === 'always' && { always: true as const }), reason: allow ? reason : `${reason}。不要重试或绕过，换别的办法或直接告诉主人做不了。` });
    return this.ledger.db.prepare('SELECT * FROM brain_permissions WHERE id=?').get(id) as Permit;
  }

  byCode(code: string): Permit | undefined {
    return this.ledger.db.prepare('SELECT * FROM brain_permissions WHERE short_code=? ORDER BY rowid DESC LIMIT 1').get(code) as Permit | undefined;
  }

  /** 启动时收掉上次没批完的。 */
  expireStale(): void {
    this.ledger.db.prepare("UPDATE brain_permissions SET status='expired',reason='元重启了',decided_at=? WHERE status='pending'").run(new Date().toISOString());
  }

  private close(id: string, status: Permit['status'], reason: string): void {
    this.ledger.db.prepare("UPDATE brain_permissions SET status=?,reason=?,decided_at=? WHERE id=? AND status='pending'").run(status, reason, new Date().toISOString(), id);
    this.shots.delete(id);
    this.offers.delete(id);
    this.tickets.delete(id);
    this.onChange();
  }
}
