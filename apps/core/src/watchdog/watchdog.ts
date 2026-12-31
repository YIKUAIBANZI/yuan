import { actionLabel } from '@yuan/shared';
import type { Assignment, WorkerEvent } from '@yuan/shared';
import type { WatchdogConfig } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { ACTIVE_KINDS, assignmentActivity } from '../ledger/activity.ts';
import { newId } from '../ledger/ids.ts';
import { Tickets } from '../ledger/tickets.ts';
import { retriesUsed } from '../ledger/inbox-actions.ts';
import { confirmProcessExit, MAX_RESUMES, reconcileProcessLoss } from '../ledger/reconcile.ts';

type ObjectData = Record<string, unknown>;
function object(value: unknown): ObjectData { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工人事件格式无效'); return value as ObjectData; }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function time(value: string): number { const at = Date.parse(value); if (!Number.isFinite(at)) throw new Error('工人事件时间无效'); return at; }
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}
type Call = { id: string; name?: string; input?: ObjectData; status?: string };
function callsIn(events: WorkerEvent[]): Call[] {
  const calls: Call[] = []; const known = new Map<string, Call>();
  for (const event of events) {
    if (event.kind !== 'tool_call' && event.kind !== 'tool_result') continue;
    const p = object(JSON.parse(event.payload));
    if (typeof p.toolCallId !== 'string') throw new Error('工具调用缺少编号');
    let call = known.get(p.toolCallId);
    if (!call) { call = { id: p.toolCallId }; calls.push(call); known.set(call.id, call); }
    const meta = p._meta as { claudeCode?: { toolName?: string } } | undefined;
    const name = meta?.claudeCode?.toolName ?? p.name;
    if (typeof name === 'string') call.name = name;
    if (p.rawInput !== undefined && p.rawInput !== null) call.input = object(p.rawInput);
    if (typeof p.status === 'string') call.status = p.status;
  }
  return calls;
}
function repeated(calls: Call[], threshold: number): boolean {
  let previous: string | null = null; let n = 0;
  for (const c of calls) {
    const key = c.name && c.input && Object.keys(c.input).length ? canonical([c.name, c.input]) : null;
    n = key && key === previous ? n + 1 : key ? 1 : 0; previous = key;
    if (n >= threshold) return true;
  }
  return false;
}
function testsFail(calls: Call[], prefixes: string[], threshold: number): boolean {
  let previous = ''; let n = 0;
  for (const c of calls) {
    if (c.name !== 'Bash' || typeof c.input?.command !== 'string') continue;
    const command = c.input.command.trim();
    // 只承认已放行的测试命令前缀，边界按空格；普通 shell 命令不猜成测试。
    if (!prefixes.some(p => /(?:\btest(?:s)?\b|\bpytest\b|\bvitest\b|\bjest\b)/u.test(p) && (command === p || command.startsWith(`${p} `)))) continue;
    if (c.status === 'pending' || c.status === 'in_progress' || !c.status) continue;
    n = c.status === 'failed' ? command === previous ? n + 1 : 1 : 0; previous = command;
    if (n >= threshold) return true;
  }
  return false;
}

export class Watchdog {
  private timer?: ReturnType<typeof setInterval>;
  private scanning = false;
  private readonly options: { ledger: Ledger; config: WatchdogConfig; now?: () => number; log: (entry: { type: string; [key: string]: unknown }) => void; wakeEffects?: () => void; updated?: (ticketId: string) => void; bashAllow?: string[]; settling?: (assignmentId: string) => 'verifying' | 'held' | null; reconnect?: (assignmentId: string) => void };
  constructor(options: Watchdog['options']) { this.options = options; }
  start(): void { if (!this.timer) this.timer = setInterval(() => this.runOnce(), this.options.config.scan_interval_ms); }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
  runOnce(): void {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const assignments = this.options.ledger.db.prepare("SELECT * FROM assignments WHERE status='running' ORDER BY rowid").all() as Assignment[];
      for (const a of assignments) {
        // 第 356 条：本轮已结束、元正在核实结果时，工人进程退出是正常的；这段时间不巡检，结果由核实收尾。
        const settling = this.options.settling?.(a.id) ?? null;
        if (settling === 'verifying') continue;
        try { this.check(a, settling === 'held'); }
        catch { this.error(a); }
      }
    } catch {
      // 连 Assignment 都读不到时，用固定服务键出卡；若整个库不可写，至少保留日志。
      this.error({ id: 'core-watchdog', ticket_id: null });
    } finally { this.scanning = false; }
  }
  private error(a: { id: string; ticket_id: string | null }): void {
    this.log({ type: 'watchdog_error', assignment_id: a.id, reason: '巡检读取或写入失败，无法确认工人状态' });
    try { this.alert(a, 'watchdog_error', '巡检失败', '无法读取或核对工人状态，请检查运行日志', null, '未计用量'); }
    catch { this.log({ type: 'watchdog_alert_failed', assignment_id: a.id, reason: '告警未能写入账本' }); }
  }
  private log(entry: { type: string; [key: string]: unknown }): void {
    try { this.options.log(entry); }
    catch { process.stderr.write('巡检日志写入失败，无法确认工人状态\n'); }
  }
  private check(a: Assignment, held: boolean): void {
    const { ledger, config } = this.options; const db = ledger.db;
    const now = (this.options.now ?? Date.now)();
    const events = (db.prepare('SELECT * FROM worker_events WHERE assignment_id=? ORDER BY id DESC LIMIT 1000').all(a.id) as WorkerEvent[]).reverse();
    const last = events.filter(e => (ACTIVE_KINDS as readonly string[]).includes(e.kind)).at(-1)?.at ?? null;
    const start = time(a.started_at ?? (() => { throw new Error('工人开始时间缺失'); })());
    if (!Number.isFinite(now) || start > now || (last && time(last) > now)) throw new Error('工人事件时钟异常');
    const usageEvent = events.filter(e => e.kind === 'usage_update').at(-1);
    const usage = usageEvent ? object(JSON.parse(usageEvent.payload)) : {};
    const cost = usage.cost && typeof usage.cost === 'object' ? usage.cost as ObjectData : {};
    // ACP used 是当前上下文占用，不是累计消耗；只能用适配器核对过的实际用量。
    const tokenRows = db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='usage'").all(a.ticket_id) as { payload: string }[];
    const tokens = tokenRows.length ? tokenRows.reduce((sum, row) => {
      const value = object(JSON.parse(row.payload)).tokens;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('工人用量无效');
      return sum + value;
    }, 0) : null;
    const usd = cost.currency === 'USD' && typeof cost.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0 ? cost.amount : null;
    const metering = tokens === null && usd === null ? '未计用量' : `用量：${tokens === null ? '未计词元' : `${tokens} 词元`}，${usd === null ? '未计费用' : `${usd} 美元`}`;
    const alert = (rule: string, title: string, text: string, stop?: 'cancel' | 'pause') => this.alert(a, rule, title, text, last, metering, stop);
    // runner 握着句柄时，适配器要先杀干净进程组才交结果，进程已死只说明结果在路上；真崩溃也由 runner 的错误路径恢复。
    if (a.pid && !held && !processAlive(a.pid)) {
      if (!confirmProcessExit(a, true)) throw new Error('无法清理已消失工人的进程组');
      db.transaction(() => { reconcileProcessLoss(new Tickets(ledger), a.id); alert('process_missing', '工人连接中断', '工人进程已消失，结果未知，请检查任务'); })();
      return;
    }
    const pending = events.filter(e => e.kind === 'permission_pending').flatMap(e => {
      const p = object(JSON.parse(e.payload));
      const approval = db.prepare("SELECT detail FROM approvals WHERE id=? AND status='pending'").get(p.approval_id) as { detail: string } | undefined;
      return approval ? [{ at: e.at, detail: object(JSON.parse(approval.detail)) }] : [];
    });
    for (const p of pending) if (now - time(p.at) >= config.permission_wait_min * 60000) alert('permission_wait', '权限请求还在等你', `${actionLabel(typeof p.detail.action === 'string' ? p.detail.action : 'worker_permission')}还在等你处理，未自动批准`);
    const calls = callsIn(events);
    if (repeated(calls, config.repeat_tool_calls)) { alert('tool_loop', '可能打转', '工人在重复同一操作，已请求打断，尚未确认停止', 'cancel'); return; }
    if (testsFail(calls, this.options.bashAllow ?? [], config.test_failures)) { alert('test_failures', '可能打转', '同一测试连续失败，已请求打断，尚未确认停止', 'cancel'); return; }
    const budget = config.budget; const before = this.beforeBudgetStop(a);
    if ((budget.tokens !== null && tokens !== null && tokens - before.tokens > budget.tokens) || (budget.cost_usd !== null && usd !== null && usd - before.usd > budget.cost_usd)) {
      alert('budget', '任务超过预算', '用量超过上限，已请求暂停；请决定是否继续', 'pause'); return;
    }
    if ((budget.tokens !== null && tokens === null) || (budget.cost_usd !== null && usd === null)) alert('usage_unavailable', '任务用量无法核对', '未计用量，无法核对预算，请检查任务');
    if (!pending.length && now - (last ? time(last) : start) >= config.no_events_min * 60000) {
      // 手上没有在跑的命令，也没说自己在重试，多半是连着的那头死了：断开走崩溃续跑那条路，次数用完才打扰主人。在重试上游的不断：它活着，换个进程照样连不上，还白用一次机会。
      const activity = assignmentActivity(ledger, a);
      // 重试也会停：Antigravity 放弃后挂着不交结果，挂了 13 个半小时。最后一次重试之后又这么久没下文，就当挂住了。
      const lastRetry = events.filter(e => e.kind === 'upstream_retry').at(-1)?.at;
      const retrying = activity.doing === 'retry' && !!lastRetry && now - time(lastRetry) < config.no_events_min * 60000;
      if (held && activity.doing !== 'tool' && !retrying && this.options.reconnect && retriesUsed(ledger, a.ticket_id) < MAX_RESUMES) { this.options.reconnect(a.id); return; }
      alert('no_events', '可能卡住', retrying ? `${activity.upstream}，工人一直在重试没成` : activity.doing === 'retry' ? `${activity.upstream}之后就没下文了` : '工人长时间没有新进展，请检查任务');
    }
    if (now - start >= config.timeout_min * 60000) alert('timeout', '任务运行太久', '任务已达到运行时限，请决定继续还是停止');
  }
  /** 这张票上次因为超预算停下时已经用掉的：主人点了继续，从那以后重新量一份，不然一接着做又立刻停。 */
  private beforeBudgetStop(a: Assignment): { tokens: number; usd: number } {
    return this.options.ledger.db.prepare(`WITH stop(at) AS (SELECT MAX(x.rowid) FROM watchdog_alerts w JOIN assignments x ON x.id=w.assignment_id WHERE x.ticket_id=? AND x.id<>? AND w.rule='budget')
      SELECT COALESCE((SELECT SUM(json_extract(e.payload,'$.tokens')) FROM worker_events e JOIN assignments x ON x.id=e.assignment_id WHERE x.ticket_id=? AND x.rowid<=stop.at AND e.kind='usage'),0) AS tokens,
        COALESCE((SELECT json_extract(e.payload,'$.cost.amount') FROM worker_events e JOIN assignments x ON x.id=e.assignment_id WHERE x.rowid=stop.at AND e.kind='usage_update' ORDER BY e.id DESC LIMIT 1),0) AS usd FROM stop`)
      .get(a.ticket_id, a.id, a.ticket_id) as { tokens: number; usd: number };
  }
  private alert(a: { id: string; ticket_id: string | null }, rule: string, title: string, text: string, last: string | null, metering: string, stop?: 'cancel' | 'pause'): void {
    const { ledger } = this.options; const db = ledger.db; const tickets = new Tickets(ledger);
    const at = new Date((this.options.now ?? Date.now)()).toISOString();
    const body = { type: 'watchdog', assignment_id: a.id, rule, title, text: `${text}；${metering}`, last_event_at: last };
    const changed = db.transaction(() => {
      const inserted = db.prepare('INSERT OR IGNORE INTO watchdog_alerts(id,assignment_id,ticket_id,rule,detail,at) VALUES(?,?,?,?,?,?)').run(newId('wda'), a.id, a.ticket_id, rule, JSON.stringify(body), at).changes;
      // 同一单接着跑、同一条规则又响：原地改那张还开着的卡，不再加一张、不再推送。
      const open = db.prepare("SELECT id FROM inbox_items WHERE kind='alert' AND ref_id IS ? AND status='open' AND json_extract(body,'$.type')='watchdog' AND json_extract(body,'$.rule')=? ORDER BY created_at DESC LIMIT 1").get(a.ticket_id, rule) as { id: string } | undefined;
      // 一轮工人同一条规则只报一次。巡检自己读不了账本不属于哪一轮，没有结束的时候：上一张被主人关了又读不了，就是新的一次。
      if (!inserted && (a.ticket_id !== null || open)) return false;
      if (open) db.prepare('UPDATE inbox_items SET body=?,created_at=? WHERE id=?').run(JSON.stringify(body), at, open.id);
      else {
        const id = newId('inb');
        db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)").run(id, a.ticket_id, JSON.stringify(body), at);
        tickets.effect(`watchdog:${a.ticket_id === null ? id : a.id}:${rule}`, 'notify', { assignmentId: a.id, ticketId: a.ticket_id, inboxId: id });
      }
      const op = `watchdog-cancel:${a.id}:${rule}`;
      if (stop === 'pause' && a.ticket_id) tickets.pause(op, a.ticket_id);
      if (stop === 'cancel' && a.ticket_id && tickets.assignment(a.id).status === 'running') {
        tickets.transition(a.id, 'stop_requested');
        tickets.effect(op, 'send_cancel', { assignmentId: a.id, ticketId: a.ticket_id });
      }
      return true;
    })();
    if (changed) { this.options.wakeEffects?.(); if (a.ticket_id) this.options.updated?.(a.ticket_id); }
  }
}
