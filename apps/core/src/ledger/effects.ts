import type { Effect } from '@yuan/shared';
import type { Ledger } from './db.ts';
import { newId } from './ids.ts';
// 仅用于 core 主动关闭；可取消的代答不把退出算作一次外部失败。
export class EffectInterrupted extends Error {}
// 时机未到（如工人还没停下）：放回队列、不占尝试次数，delayMs 后再取；落盘在 effects 表，重启不丢。
export class EffectDeferred extends Error {
  readonly delayMs: number;
  constructor(message: string, delayMs = 5000) { super(message); this.delayMs = delayMs; }
}
const EFFECT_NAMES: Record<string, string> = {
  start_assignment: '派活', resume: '让工人接着做', delegate_question: '代答工人的提问', notify: '发告警通知', discard_branch: '删分支',
  reject_permission: '回绝工人的权限请求', execute_approval: '执行你批准的动作', send_steer: '把补充转给工人', send_cancel: '给工人发停止请求', channel_send: '发消息',
};
/** 试完次数后告诉主人的那句：说清是哪个动作。 */
export const effectFailure = (kind: string, reason: string): string => `${EFFECT_NAMES[kind] ?? '外部动作'}没成功，已尝试 5 次：${reason}`;
export const STEER_EXHAUSTED = '转交重试耗尽';

/**
 * 这个试完次数的动作还能不能再做一遍。派活和续跑失败时票已经按没做成结束、元也收到了，再做会和重派撞车；
 * 代答失败已经另出问题卡；渠道消息可能发出去了一半。这几种不给重试。
 */
export function retryableEffect(ledger: Ledger, effectId: string | null): Effect | undefined {
  const db = ledger.db;
  const effect = db.prepare("SELECT * FROM effects WHERE id=? AND status='failed'").get(effectId) as Effect | undefined;
  if (!effect) return undefined;
  const p = JSON.parse(effect.payload) as { ticketId?: string; assignmentId?: string; approvalId?: string };
  const ticket = db.prepare('SELECT status,branch_discarded_at FROM tickets WHERE id=?').get(p.ticketId) as { status: string; branch_discarded_at: string | null } | undefined;
  if (!ticket) return undefined;
  const live = ticket.status !== 'ended';
  const has = (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) !== undefined;
  const ok = effect.kind === 'discard_branch' ? !ticket.branch_discarded_at
    : effect.kind === 'send_cancel' ? has("SELECT 1 FROM assignments WHERE id=? AND status='stop_requested'", p.assignmentId)
    // 之后又补过话的不重发旧的：顺序反了工人会按过时的做。
    : effect.kind === 'send_steer' ? live && has("SELECT 1 FROM steers s WHERE s.ticket_id=? AND s.status='failed' AND s.reason=? AND NOT EXISTS (SELECT 1 FROM steers n WHERE n.ticket_id=s.ticket_id AND n.rowid>s.rowid AND (n.status<>'failed' OR n.reason<>s.reason))", p.ticketId, STEER_EXHAUSTED)
    // 占过执行位的可能已经做了一半，执行器自己也不会重跑。
    : effect.kind === 'execute_approval' ? live && has("SELECT 1 FROM approvals WHERE id=? AND status='approved' AND exec_result IS NULL", p.approvalId)
    : (effect.kind === 'reject_permission' || effect.kind === 'notify') && live;
  return ok ? effect : undefined;
}
/** 重新排队、次数清零、关卡，一个事务；卡已经关了或动作不能重做返回 undefined。 */
export function retryEffect(ledger: Ledger, inboxId: string): { ticketId: string } | undefined {
  const db = ledger.db;
  return db.transaction(() => {
    const card = db.prepare("SELECT ref_id FROM inbox_items WHERE id=? AND kind='alert' AND status='open'").get(inboxId) as { ref_id: string | null } | undefined;
    const effect = card && retryableEffect(ledger, card.ref_id);
    if (!effect) return undefined;
    const { ticketId } = JSON.parse(effect.payload) as { ticketId: string };
    if (effect.kind === 'send_steer') db.prepare("UPDATE steers SET status='recorded',reason=NULL WHERE ticket_id=? AND status='failed' AND reason=?").run(ticketId, STEER_EXHAUSTED);
    db.prepare("UPDATE effects SET status='pending',attempts=0,next_at=?,result=NULL WHERE id=?").run(new Date(0).toISOString(), effect.id);
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(inboxId);
    return { ticketId };
  })();
}
export class EffectDispatcher {
  private timer?: ReturnType<typeof setTimeout>;
  private task?: Promise<void>;
  private readonly detached = new Set<Promise<void>>();
  private closed = false;
  private readonly options: { ledger: Ledger; execute: (effect: Effect) => Promise<unknown>; onFailed?: (effect: Effect, reason: string) => void; onDone?: (effect: Effect) => void; log?: (entry: { type: string; [key: string]: unknown }) => void; now?: () => number; backoffMs?: number[] };
  constructor(options: EffectDispatcher['options']) { this.options = options; }
  async runOnce(): Promise<boolean> {
    return this.dispatchNext(false);
  }
  private async dispatchNext(detachDelegation: boolean): Promise<boolean> {
    if (this.closed) return false;
    const { ledger, now = Date.now } = this.options;
    const db = ledger.db;
    const effect = db.transaction(() => {
      const e = db.prepare("SELECT * FROM effects WHERE status='pending' AND (next_at IS NULL OR next_at<=?) ORDER BY rowid LIMIT 1").get(new Date(now()).toISOString()) as Effect | undefined;
      if (!e) return undefined;
      const exhausted = e.attempts >= 5;
      db.prepare("UPDATE effects SET status='inflight',attempts=? WHERE id=?").run(exhausted ? e.attempts : e.attempts + 1, e.id);
      return { ...e, status: 'inflight' as const, attempts: exhausted ? e.attempts : e.attempts + 1, exhausted };
    })();
    if (!effect) return false;
    if (detachDelegation && effect.kind === 'delegate_question') {
      // 先在事务中认领，再脱离串行；pending 查询不会再次取到同一条。
      const task = this.executeClaimed(effect).finally(() => {
        this.detached.delete(task);
        // 串行循环可能已空闲；失败退避也必须重新安排 next_at 定时。
        this.kick();
      });
      this.detached.add(task);
      // 数据库/回调异常仍可由重启的 inflight 恢复处理，避免游离的 rejected promise。
      void task.catch(() => {});
    } else await this.executeClaimed(effect);
    return true;
  }
  private async executeClaimed(effect: Effect & { exhausted: boolean }): Promise<void> {
    const { ledger, execute, onFailed, now = Date.now, backoffMs = [1000, 5000, 30000, 120000] } = this.options;
    const db = ledger.db;
    try {
      if (effect.exhausted) throw new Error('已达到 5 次尝试上限');
      const result = await execute(effect);
      db.prepare("UPDATE effects SET status='done',result=? WHERE id=?").run(JSON.stringify(result ?? null), effect.id);

    } catch (error) {
      if (error instanceof EffectInterrupted) {
        db.prepare("UPDATE effects SET status='pending',attempts=?,next_at=NULL WHERE id=?").run(effect.attempts - 1, effect.id);
        return;
      }
      if (error instanceof EffectDeferred) {
        db.prepare("UPDATE effects SET status='pending',attempts=?,next_at=?,result=? WHERE id=?").run(effect.attempts - 1, new Date(now() + error.delayMs).toISOString(), error.message, effect.id);
        return;
      }
      const failed = effect.attempts >= 5;
      // 真正的原因每次都记日志、留在 result 里，用完次数时带进卡和派工的那句话；只写「执行失败」查不出是哪一步坏的。
      const reason = error instanceof Error ? error.message : String(error);
      this.options.log?.({ type: 'effect_failed', effect_id: effect.id, kind: effect.kind, attempt: effect.attempts, error: reason });
      db.transaction(() => {
        db.prepare('UPDATE effects SET status=?,next_at=?,result=? WHERE id=?').run(failed ? 'failed' : 'pending', new Date(now() + (backoffMs[effect.attempts - 1] ?? 0)).toISOString(), `外部动作执行失败：${reason}`, effect.id);
        if (failed) {
          db.prepare('INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,?,?,?,?,?)').run(newId('inbox'), 'alert', effect.id, effectFailure(effect.kind, reason), 'open', new Date(now()).toISOString());
          onFailed?.(effect, reason);
        }
      })();
    }
    if ((db.prepare('SELECT status FROM effects WHERE id=?').get(effect.id) as { status: string }).status === 'done') this.options.onDone?.(effect);
  }
  kick(): void {
    if (this.closed || this.task) return;
    clearTimeout(this.timer);
    this.task = (async () => { while (!this.closed && await this.dispatchNext(true)) { /* 只有代答脱离串行。 */ } })().finally(() => {
      this.task = undefined;
      if (this.closed) return;
      const next = this.options.ledger.db.prepare("SELECT min(COALESCE(next_at,'1970-01-01T00:00:00.000Z')) AS at FROM effects WHERE status='pending'").get() as { at: string | null };
      if (next.at !== null) this.timer = setTimeout(() => this.kick(), Math.max(0, Date.parse(next.at) - (this.options.now ?? Date.now)()));
    });
  }
  async close(): Promise<void> { this.closed = true; clearTimeout(this.timer); await this.task; await Promise.allSettled(this.detached); }
}
