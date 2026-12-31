// 工人的工具口：每轮工人一个 unix socket，桥上只露这张票白名单里的外部工具。
// MCP 的配置和凭据只在 core；往外发、花钱的，和进主人设了先问的网站的，不执行，转成主人的审批卡，批了由 core 代调这一次。
// 外部工具的返回内容是数据：这里只转交，不解析、不执行里面的任何东西。
// 元的子 agent 另在同一个口子上拿搜索和读网页：用的是 core 的搜索 key 和抓取逻辑，执行也在 core。
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { ToolPort, type ToolOutcome } from '../agent/brain/tool-port.ts';
import type { YuanTool } from '../agent/types.ts';
import type { Holder, McpHub, McpToolInfo } from '../agent/mcp.ts';
import { platform } from '../platform/index.ts';
import { ApprovalNotSent, type ApprovalExecutor, type ExecResult } from '../ledger/approval-executors.ts';
import type { Ledger } from '../ledger/db.ts';
import { addApproval, expireApproval } from '../ledger/inbox.ts';
import { liveGrants } from '../ledger/task-grants.ts';
import { sameSite, uploadFiles } from './access.ts';
import { MAIL_CALLS_MAX } from '../intro/material.ts';

export const EXTERNAL_TOOL_ACTION = 'external_tool';

const NEEDS_APPROVAL = '这一步要主人点头，已经交给他审批，现在还没执行。批了以后由元来执行这一次，再带着结果在这个会话里叫你接着做；不要重试，也不要换别的办法做同一件事。不靠它的部分先做完，然后结束本轮，写明这一步在等批准。这一步要是在网页上，等的时候别再动浏览器：页面一变，批了也对不上。';
const label = (t: { server: string; name: string }) => `${t.server}.${t.name}`;
// 卡上的分类：进主人设了先问的网站（自带的那台另给了分类就用它的，比如应用）。
const SITE = 'site';

// 白名单一项是「服务名」（整台）或「服务名.工具名」。
export function resolveAllow(catalog: McpToolInfo[], allow: string[]): { tools: McpToolInfo[]; unknown: string[] } {
  const picked = new Map<string, McpToolInfo>(); const unknown: string[] = [];
  for (const item of allow) {
    const hits = catalog.filter((t) => item === t.server || item === label(t));
    if (!hits.length) unknown.push(item);
    for (const t of hits) picked.set(label(t), t);
  }
  return { tools: [...picked.values()], unknown };
}

export type ToolGrant = { socket: string; token: string; external: boolean; close(): void };
// 口子上的名字照 Claude Code 的：core 的权限策略按这两个名字判。
const WEB_NAMES: Record<string, string> = { web_search: 'WebSearch', web_fetch: 'WebFetch' };
type Web = (signal: AbortSignal) => YuanTool[];
type Options = { hub: () => McpHub | undefined; ledger: Ledger; failed?: (error: unknown) => void; event(assignmentId: string, kind: string, payload: unknown): void; update(ticketId: string): void };
// said：这张票上主人明说过的动作类别；在里面的不出卡，直接执行。主人在设置里点名要问的网站不认它。
// allow 含主人中途单独放开的；own 只是派活时给的那几样，不在里面的每次用都要查授权还在不在。
type Round = { ticketId: string; assignmentId: string; allow: string[]; own?: string[]; said?: string[] };
/** 卡上要传的一个文件。copy 是出卡那一刻的副本，批的是它、传的也是它；stamp 看原文件后来改没改。 */
type UploadFile = { path: string; copy: string; stamp: string };
type CardDetail = { args: unknown; site?: string; files?: UploadFile[] };

export class WorkerTools {
  private readonly o: Options;
  constructor(o: Options) { this.o = o; }

  async open(input: Round & { tmp: string; web?: Web }): Promise<ToolGrant | null> {
    const { tools } = resolveAllow(this.o.hub()?.catalog() ?? [], input.allow);
    if (!tools.length && !input.web) return null;
    const granted = new Map(tools.map((t) => [`${t.server}__${t.name}`, t]));
    // 收工关口时把还在路上的搜索、抓取一起停掉。
    const stop = new AbortController();
    const web = new Map((input.web?.(stop.signal) ?? []).map((t) => [WEB_NAMES[t.name] ?? t.name, t]));
    const socket = platform.ipc.path(input.tmp, 'tools');
    const port = new ToolPort({
      failed: (error) => this.o.failed?.(error),
      tools: () => [
        ...[...web].map(([name, t]) => ({ name, description: t.description, parameters: t.parameters })),
        ...[...granted].map(([name, t]) => ({ name, description: t.description, parameters: t.inputSchema as never })),
      ],
      call: (_channel, name, args) => {
        const w = web.get(name);
        return w ? runWeb(w, args) : this.call(input, granted.get(name), name, args, stop.signal);
      },
    }, { socket });
    await port.ready();
    return { socket, token: port.token, external: tools.length > 0, close: () => { stop.abort(); port.close(); this.o.hub()?.release(input.ticketId); } };
  }

  private async call(round: Round, tool: McpToolInfo | undefined, name: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const note = (outcome: string, extra: object = {}) => this.o.event(round.assignmentId, 'external_tool', { tool: tool ? label(tool) : name, outcome, ...extra });
    if (!tool) { note('not_granted'); return { text: '这张票没给这个工具', isError: true }; }
    const hub = this.o.hub();
    const { busy, note: before } = hub?.hold(tool.server, holderOf(this.o.ledger.db.prepare('SELECT id,title FROM tickets WHERE id=?').get(round.ticketId) as { id: string; title: string })) ?? {};
    if (busy) { note('busy'); return { text: busy, isError: true }; }
    const head = before ? `${before}\n` : '';
    const gate = hub ? hub.gate(tool.server, tool.name, args) : tool.gate && { floor: tool.gate };
    if (gate?.block) { note('blocked'); return { text: head + gate.block, isError: true }; }
    const own = (round.own ?? round.allow).some((a) => a === tool.server || a === label(tool));
    const grants = liveGrants(this.o.ledger, round.ticketId, round.assignmentId).flatMap(({ target: g }) => (g.can === 'tool' && (g.tool === tool.server || g.tool === label(tool)) ? [g] : []));
    if (!own && !grants.length) { note('not_granted'); return { text: '这个工具的临时权限已经收回了', isError: true }; }
    // 按网站给的：只认这次动的就是那个网站。说不出在哪个网站的（回上一页、列标签页）不算。
    const host = hub?.where(tool.server, tool.name, args);
    const paths = tool.name === 'browser_file_upload' ? (args as { paths?: unknown }).paths : undefined;
    // 关文件选择框说不出在哪页（上一步失败了就认不得），也得让它关；关完落在放开的网站以外，照样不给内容。
    const closing = tool.name === 'browser_file_upload' && !(Array.isArray(paths) && paths.length);
    const sites = grants.filter((g) => g.site !== undefined && (closing || sameSite(g.site, host)));
    if (!own && grants.some((g) => g.site) && !sites.length) {
      note('outside_grant');
      return { text: `${head}主人只给这一单放开了 ${grants.map((g) => g.site).join('、')}，这一步${host ? `在 ${host}` : '说不准在哪个网站'}，没有执行`, isError: true };
    }
    const files = grantedFiles(paths, sites.flatMap((g) => g.files ?? []));
    const enter = sites.length ? undefined : gate?.enter;
    // 授权只免两张卡：进这个网站，和传点了名的那几个文件。页面上点发送、提交、付款照旧一次一问。
    const exempt = !gate?.forced && gate?.floor === 'external_send' && (files.length > 0 || round.said?.includes('external_send'));
    const floor = exempt ? undefined : gate?.floor;
    const upload = floor && Array.isArray(paths) ? this.uploadOf(round.ticketId, paths) : undefined;
    if (typeof upload === 'string') { note('blocked'); return { text: head + upload, isError: true }; }
    const redo = upload && !enter ? this.takeRedo(round.ticketId, tool, host, upload) : undefined;
    if ((enter || floor) && !redo) {
      const approvalId = this.ask(round, tool, floor ?? gate?.card ?? SITE, args, enter, host, upload);
      note('needs_approval', { approval_id: approvalId });
      return { text: head + NEEDS_APPROVAL, isError: false };
    }
    if (!hub) { note('error'); return { text: '外部工具服务没连上', isError: true }; }
    // 初识读邮箱只给几十次：各家搜索语法不一样，放开了会一直翻下去。
    if (this.o.ledger.db.prepare('SELECT 1 FROM intro_runs WHERE ticket_id=?').get(round.ticketId) && this.callsMade(round.ticketId) >= MAIL_CALLS_MAX) { note('capped'); return { text: '够了，交吧', isError: true }; }
    // 外部服务断线或协议出错会抛；要回给工人一句话，不然它干等到超时。
    const db = this.o.ledger.db;
    const stopped = db.prepare("SELECT 1 FROM assignments WHERE id=? AND (status IN ('stop_requested','stopped') OR cancel_kind IS NOT NULL)");
    const bound = redo ? { approved: true, files: redo.copies }
      : sites.length && (!own || gate?.enter || files.length) ? { files: files.length ? hub.stage(tool.server, files, round.ticketId) : [], within: (h: string | undefined) => sites.some((g) => sameSite(g.site as string, h)) } : undefined;
    const r = await hub.call(tool.server, tool.name, args, {
      get aborted() { return signal.aborted || !!stopped.get(round.assignmentId); },
    }, undefined, bound).catch((e: unknown): ToolOutcome => ({ text: `调用失败：${e instanceof Error ? e.message : String(e)}`, isError: true }));
    redo?.settle(r);
    // 元这边不用批的，服务自己要主人确认：照样出卡，批了从头做一次。
    if (r.ask !== undefined) {
      const approvalId = this.ask(round, tool, 'external_send', args, undefined, host, undefined, r.ask);
      note('needs_approval', { approval_id: approvalId });
      return { text: head + NEEDS_APPROVAL, isError: false };
    }
    note(r.isError ? 'error' : 'ok', redo && { approval_id: redo.id });
    return { ...r, text: head + r.text };
  }

  private callsMade(ticketId: string): number {
    return (this.o.ledger.db.prepare("SELECT COUNT(*) AS n FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='external_tool' AND json_extract(e.payload,'$.outcome') IN ('ok','error')").get(ticketId) as { n: number }).n;
  }

  /** 要传的文件能不能拿去问主人；能就回真实路径和此刻的样子，不能就回原因。 */
  private uploadOf(ticketId: string, paths: unknown[]): Omit<UploadFile, 'copy'>[] | string {
    const row = this.o.ledger.db.prepare('SELECT s.cwd FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1').get(ticketId) as { cwd: string | null } | undefined;
    const real = uploadFiles(paths, { home: homedir(), dataDir: this.o.ledger.dataDir, cwd: row?.cwd });
    return typeof real === 'string' ? real : real.map((path) => { const s = statSync(path); return { path, stamp: `${s.size}:${s.mtimeMs}` }; });
  }

  /** 主人批过、但确定没发出去的那次上传：同一张票、同一个网站、同样的文件才认，认一次就用掉。 */
  private takeRedo(ticketId: string, tool: McpToolInfo, site: string | undefined, files: Omit<UploadFile, 'copy'>[]) {
    const db = this.o.ledger.db;
    const save = (id: string, r: ExecResult, at: string | null = null) => db.prepare('UPDATE approvals SET exec_result=?,executed_at=? WHERE id=?').run(JSON.stringify(r), at, id);
    const rows = db.prepare("SELECT id,detail,exec_result FROM approvals WHERE ticket_id=? AND status='approved' AND json_extract(detail,'$.tool')=? AND json_extract(exec_result,'$.redo')=1 ORDER BY rowid").all(ticketId, label(tool)) as { id: string; detail: string; exec_result: string }[];
    const hit = rows.find((r) => sameUpload(JSON.parse(r.detail) as CardDetail, site, files));
    if (!hit) return undefined;
    // 先当作做了一半：这一步当中 core 退了，不能再放行第二次。
    save(hit.id, { ok: false, reason: '上次执行中断，结果未知，没有重试' });
    return {
      id: hit.id, copies: ((JSON.parse(hit.detail) as CardDetail).files ?? []).map((f) => f.copy),
      settle: (r: ToolOutcome) => {
        if (r.unsent) save(hit.id, JSON.parse(hit.exec_result) as ExecResult);
        else if (r.isError) save(hit.id, { ok: false, reason: r.text.slice(0, 300) });
        else save(hit.id, { ok: true, text: `已执行 ${label(tool)}` }, new Date().toISOString());
      },
    };
  }

  // 同一张票同一工具同样参数，已有没处理完的卡（待批，或批了还没执行）就沿用那张：批了一张叫醒工人时，别的卡可能还挂着。
  // 上传看网站和文件：页面动过、参数里的绑定换了，也还是同一件事。
  private ask(round: Round, tool: McpToolInfo, category: string, args: unknown, enter: string | undefined, site: string | undefined, upload: Omit<UploadFile, 'copy'>[] | undefined, question?: string): string {
    const { ledger } = this.o; const same = JSON.stringify(args ?? {});
    // 页面绑定是给 core 对的，主人看不懂，不上卡面。
    const plain = { ...(args as object), _yuanBinding: undefined };
    const what = question !== undefined ? `${label(tool)}：${question}` : upload ? `往 ${site ?? '当前网页'} 上传 ${upload.map((f) => f.path).join('、')}` : `${label(tool)} ${tool.account ? `${tool.account}：` : ''}${JSON.stringify(plain).slice(0, 300)}`;
    const id = ledger.db.transaction(() => {
      const open = (ledger.db.prepare("SELECT id,status,detail FROM approvals WHERE ticket_id=? AND action='worker_permission' AND json_extract(detail,'$.action')=? AND json_extract(detail,'$.tool')=? AND (status='pending' OR (status='approved' AND executed_at IS NULL AND exec_result IS NULL))")
        .all(round.ticketId, EXTERNAL_TOOL_ACTION, label(tool)) as { id: string; status: string; detail: string }[]).map((row) => ({ ...row, card: JSON.parse(row.detail) as CardDetail }));
      const hit = open.find(({ card }) => (upload ? sameUpload(card, site, upload) : JSON.stringify(card.args) === same));
      if (hit) return { id: hit.id, fresh: false };
      // 出卡以后文件又改了：旧卡批的是旧内容，换成新的这张。
      if (upload) for (const old of open) if (old.status === 'pending' && sameUpload(old.card, site, upload, false)) expireApproval(ledger, old.id, '文件后来又改了，另出了一张');
      const copies = upload && this.o.hub()?.stage(tool.server, upload.map((f) => f.path), round.ticketId);
      return { id: addApproval(ledger, round.ticketId, 'worker_permission', {
        assignment_id: round.assignmentId, action: EXTERNAL_TOOL_ACTION, category, tool: label(tool), server: tool.server, name: tool.name,
        args: args ?? {}, ...(site && { site }), ...(upload && copies && { files: upload.map((f, i) => ({ ...f, copy: copies[i] })) }),
        text: `${enter ? `${enter}：` : ''}${what}`, reason: enter ?? (question !== undefined ? `${tool.server} 要你确认` : '外部工具往外发或花钱，要你点头'),
      }), fresh: true };
    })();
    if (id.fresh) this.o.update(round.ticketId);
    return id.id;
  }
}

/** 是不是同一次上传：网站一样、文件一样；unchanged 再要求文件内容没动过。 */
const sameUpload = (card: CardDetail, site: string | undefined, files: Omit<UploadFile, 'copy'>[], unchanged = true): boolean =>
  !!card.files && card.site === site && card.files.length === files.length && card.files.every((f, i) => f.path === files[i]?.path && (!unchanged || f.stamp === files[i]?.stamp));

/** 要传的每一个都在点了名的里面，才回它们的真实路径；差一个都不算。 */
function grantedFiles(paths: unknown, allowed: string[]): string[] {
  if (!Array.isArray(paths) || !paths.length) return [];
  const real = paths.map((p) => typeof p === 'string' && existsSync(p) ? realpathSync(p) : '');
  return real.every((p) => allowed.includes(p)) ? real : [];
}
/** 占用按票算：同一张票接着派的那一轮还是它。 */
const holderOf = (t: { id: string; title: string }): Holder => ({ id: t.id, of: t.id, name: t.title, idle: true });

// 搜索和读网页是读：不过审批，不记外部工具的账。没配 key、参数不对、网页打不开都回一句话给工人。
function runWeb(tool: YuanTool, args: unknown): Promise<{ text: string; isError: boolean }> {
  return tool.execute(randomUUID(), (args ?? {}) as never).then(
    (out) => ({ text: out.content.map((c) => ('text' in c ? c.text : '')).join(''), isError: false }),
    (e: unknown) => ({ text: e instanceof Error ? e.message : String(e), isError: true }),
  );
}

export function externalToolExecutor(hub: () => McpHub | undefined): ApprovalExecutor {
  return async ({ detail, signal, ticket }) => {
    const h = hub();
    if (!h) throw new ApprovalNotSent('外部工具服务没连上');
    const { server, name, args, files } = detail as { server: string; name: string } & CardDetail;
    const { busy } = h.hold(server, holderOf(ticket));
    if (busy) throw new ApprovalNotSent(busy);
    // 工人可能早收工了，这一步做完就放。
    const r = await h.call(server, name, args, signal, undefined, { approved: true, ...(files && { files: files.map((f) => f.copy) }) }).finally(() => h.release(ticket.id));
    if (r.unsent) throw new ApprovalNotSent(r.text);
    if (r.isError) throw new Error(r.text.slice(0, 300));
    return `已执行 ${server}.${name}：${r.text.slice(0, 4000)}`;
  };
}
