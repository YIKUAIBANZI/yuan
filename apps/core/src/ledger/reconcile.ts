import { execFileSync } from 'node:child_process';
import type { Assignment } from '@yuan/shared';
import type { Ledger } from './db.ts';
import { newId } from './ids.ts';
import { retriesUsed } from './inbox-actions.ts';
import { isPausing, settlePaused, switchTarget } from './pause.ts';
import { Tickets } from './tickets.ts';
import { processGroupExists, terminateProcessGroupSync } from '../workers/process-group.ts';
export const MAX_RESUMES = 2;
export type ExitCheck = (assignment: Assignment, terminate: boolean) => boolean;
// pid 相同不等于同一个工人：命令行要对得上，未知时保留停止请求。脚本入口的工人起来后，系统在记下的命令前面加了解释器（node /path/auggie …）。
const sameCommand = (current: string, recorded: string): boolean => current === recorded || current.endsWith(` ${recorded}`);
export function processExitCheck(inspect: (pid: number) => string | null, terminateProcess?: (pid: number) => void): ExitCheck {
  return (a, terminate) => {
    if (!a.pid) return true;
    const command = () => inspect(a.pid ?? 0);
    const group = a.process_group_id === a.pid ? a.pid : null;
    const gone = () => !group || !processGroupExists(group);
    const current = command(); if (current === '' && (!terminate || gone())) return true;
    if (current === '' && terminate && group) {
      terminateProcessGroupSync(group);
      const until = Date.now() + 1000;
      while (!gone() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      return gone();
    }
    if (current === null || !a.process_command) return false;
    if (!sameCommand(current, a.process_command)) return true;
    if (!terminate) return false;
    try { if (terminateProcess) terminateProcess(a.pid); else if (group) terminateProcessGroupSync(group); else process.kill(a.pid, 'SIGKILL'); } catch { return command() === '' && gone(); }
    const end = Date.now() + 1000;
    while (Date.now() < end) {
      const next = command(); if ((next === '' && gone()) || (next !== null && next !== '' && !sameCommand(next, a.process_command))) return true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return false;
  };
}
export const confirmProcessExit: ExitCheck = processExitCheck((pid) => {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return ''; return null; }
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch (error) { if (error && typeof error === 'object' && 'status' in error && error.status === 1) return ''; return null; }
});
export function recoverAssignment(tickets: Tickets, assignmentId: string, notify: (id: string, text: string) => void): void {
  const db = tickets.ledger.db; let a = tickets.assignment(assignmentId);
  reconcileProcessLoss(tickets, assignmentId);
  a = tickets.assignment(a.id); if (a.status !== 'unknown') return;
  // 已有后继 Assignment 时不重复恢复。
  if (tickets.latest(a.ticket_id)?.id !== a.id) return;
  const s = tickets.session(a.session_id);
  const stuck = upstreamStuck(tickets, a);
  if (s.external_id && !stuck && retriesUsed(tickets.ledger,a.ticket_id) < MAX_RESUMES) { queueResume(tickets, a); return; }
  const last = db.prepare("SELECT json_extract(payload,'$.error') AS error FROM worker_events WHERE assignment_id=? AND kind='worker_error' ORDER BY id DESC LIMIT 1").get(a.id) as { error: string } | undefined;
  const text = `${stuck ?? `工人连接中断，${s.external_id ? `已达到最多续跑 ${MAX_RESUMES} 次` : '没有能续上的会话'}`}${last ? `；最后一次报错：${last.error}` : ''}`;
  tickets.transition(a.id, 'failed', text);
  notify(a.id, text);
}
// 上游断了就立刻重连，多半还是断的，两次机会几秒就白用了。
const UPSTREAM_WAIT_MIN = [1, 5];
/** 上一次是不是栽在连不上模型上：这时候接不上会话，也是网还没通，不是会话没了。 */
export function upstreamDown(tickets: Tickets, ticketId: string): boolean {
  const last = tickets.ledger.db.prepare("SELECT json_extract(e.payload,'$.upstream') AS upstream FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='worker_error' ORDER BY e.id DESC LIMIT 1").get(ticketId) as { upstream: number | null } | undefined;
  return last?.upstream === 1;
}
/**
 * 连不上模型放弃了，接回原会话多半白等（Orca 也是：原因没变不重试，交给协调者）。
 * 上游答了话（带状态码，比如 502、429）说明网是通的，是这个模型不行，第一次就不接；
 * 只有「和上游断了」像是网断了，接一次，接回去还是不行再交。没到这一步给 undefined。
 */
function upstreamStuck(tickets: Tickets, a: Assignment): string | undefined {
  const db = tickets.ledger.db;
  if (!upstreamDown(tickets, a.ticket_id)) return undefined;
  const fails = (db.prepare("SELECT count(*) AS n FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='worker_error' AND json_extract(e.payload,'$.upstream')=1").get(a.ticket_id) as { n: number }).n;
  const retries = db.prepare("SELECT e.assignment_id AS asg, e.at, json_extract(e.payload,'$.text') AS text, json_extract(e.payload,'$.status') AS status FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='upstream_retry' ORDER BY e.id").all(a.ticket_id) as { asg: string; at: string; text: string; status: number | null }[];
  const answered = typeof retries.filter(r => r.asg === a.id).at(-1)?.status === 'number';
  if (fails < 2 && !answered) return undefined;
  const times = retries.map(r => Date.parse(r.at));
  const gaps = times.slice(1).map((t, i) => t - (times[i] ?? t)).filter(ms => ms > 0 && ms < 30 * 60_000).sort((x, y) => x - y);
  const mid = gaps[Math.floor(gaps.length / 2)];
  const every = mid === undefined ? '' : `，间隔约 ${Math.max(1, Math.round(mid / 60_000))} 分钟`;
  const model = (db.prepare("SELECT json_extract(payload,'$.model') AS model FROM worker_events WHERE assignment_id=? AND kind='init_verified' ORDER BY id DESC LIMIT 1").get(a.id) as { model: string | null } | undefined)?.model;
  const lastText = retries.at(-1)?.text;
  const seen = lastText ? `${lastText} 共 ${retries.length} 次${every}` : '连不上模型';
  const what = model ? `连不上 ${model}` : '连不上模型';
  return fails > 1 ? `工人接回原会话还是${what}，没再接：${seen}` : `工人${what}，没接回原会话：${seen}；上游一直有回应，网是通的，接回去还是这个模型`;
}
function queueResume(tickets: Tickets, a: Assignment): string {
  const id = newId('asg');
  const wait = upstreamDown(tickets, a.ticket_id) ? UPSTREAM_WAIT_MIN[retriesUsed(tickets.ledger, a.ticket_id)] ?? 0 : 0;
  tickets.ledger.db.prepare('INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,?)').run(id, a.ticket_id, a.session_id, a.worker, a.node_id, 'queued');
  tickets.effect(`resume:${a.id}`, 'resume', { assignmentId: id, ticketId: a.ticket_id });
  if (wait > 0) tickets.ledger.db.prepare('UPDATE effects SET next_at=? WHERE op_id=?').run(new Date(Date.now() + wait * 60_000).toISOString(), `resume:${a.id}`);
  return id;
}
/**
 * 续跑时工人没起来（握手超时、启动时退出）：提示还没发出去，肯定没做，所以不进 unknown，还没送的补充也放心带给下一次。
 * 次数用完回 false，由调用方按这次的原因收尾。
 */
export function retryStart(tickets: Tickets, a: Assignment, reason: string): boolean {
  if (retriesUsed(tickets.ledger, a.ticket_id) >= MAX_RESUMES) return false;
  const next = queueResume(tickets, a);
  tickets.transition(a.id, 'failed', reason);
  tickets.ledger.db.prepare("UPDATE steers SET assignment_id=? WHERE assignment_id=? AND status='recorded'").run(next, a.id);
  return true;
}
// 巡检只交出未知事实；恢复/重派仍由原恢复协议决定。
export function reconcileProcessLoss(tickets: Tickets, assignmentId: string): void {
  const a = tickets.assignment(assignmentId);
  if (a.status === 'starting' || a.status === 'running') {
    tickets.transition(a.id, 'unknown', '工人连接中断，运行结果未知');
    tickets.event(a.id, 'unknown', { reason: '连接中断' });
  }
}
export function reconcileLedger(options: { ledger: Ledger; notify: (assignmentId: string, text: string) => void; confirmExit?: ExitCheck; /** 还能不能换给他（装着、登录着）；不给就停在暂停。 */ canSwitch?: (worker: string) => boolean }): void {
  const { ledger, notify, confirmExit = confirmProcessExit } = options; const tickets = new Tickets(ledger); const db = ledger.db;
  db.transaction(() => {
    // 顺序是恢复协议的一部分；先处理 inflight，再恢复 Assignment。
    const effects = db.prepare("SELECT id,kind,payload FROM effects WHERE status='inflight' ORDER BY rowid").all() as { id: string; kind: string; payload: string }[];
    for (const effect of effects) {
      const { assignmentId } = JSON.parse(effect.payload) as { assignmentId?: string };
      const a = assignmentId ? tickets.assignment(assignmentId) : undefined;
      if (effect.kind === 'start_assignment' && a && tickets.session(a.session_id).external_id) {
        db.prepare("UPDATE effects SET status='done',result=? WHERE id=?").run('已创建 Session，转恢复流程', effect.id);
        if (a.status === 'starting' || a.status === 'running') tickets.transition(a.id, 'unknown', '启动时 core 中断');
      } else db.prepare("UPDATE effects SET status='pending' WHERE id=?").run(effect.id);
    }
    const assignments = db.prepare("SELECT * FROM assignments WHERE status IN ('starting','running','unknown','stop_requested') ORDER BY rowid").all() as Assignment[];
    for (const a of assignments) {
      if(a.cancel_kind==='steer' && a.status!=='stop_requested'){
        // ACP stdio 无法重接；补充取消不能走用户停止或失败汇报。
        if(confirmExit(a,true))db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(new Date().toISOString(),a.id);
        else {db.prepare("UPDATE assignments SET status='unknown',ended_at=? WHERE id=?").run(new Date().toISOString(),a.id);db.prepare("UPDATE steers SET status='failed',reason='重启后无法确认旧工人退出' WHERE assignment_id=? AND status IN ('recorded','cancelling')").run(a.id);}
        // 没有补充等着带它续跑了：没人会再推这张票，交给主人。
        if(tickets.latest(a.ticket_id)?.id===a.id && tickets.get(a.ticket_id)?.status!=='ended' && !db.prepare("SELECT 1 FROM steers WHERE ticket_id=? AND status IN ('recorded','cancelling')").get(a.ticket_id))tickets.setState(a.ticket_id,'waiting_user',null);
        continue;
      }
      const pendingSteer=db.prepare("SELECT 1 FROM steers WHERE assignment_id=? AND status='recorded'").get(a.id);
      // 按了停或暂停、工人还没起来的那一轮，补充肯定没发出去。
      if(pendingSteer && !(a.status==='stop_requested' && a.started_at===null) && db.prepare("SELECT 1 FROM effects WHERE kind='resume' AND json_extract(payload,'$.assignmentId')=? AND json_extract(payload,'$.steer')=1").get(a.id)){
        // prompt 发出与回执落盘之间崩溃，结果未知时不重复投递。
        db.prepare("UPDATE steers SET status='failed',reason='core 重启，上一轮补充投递结果未知，未重复投递' WHERE assignment_id=? AND status='recorded'").run(a.id);
      }
      if (a.status === 'stop_requested') {
        if (confirmExit(a, true)) {
          const to = switchTarget(ledger, a);
          tickets.transition(a.id, 'stopped');
          if (isPausing(a)) settlePaused(tickets, a, to, options.canSwitch ?? (() => false)); else notify(a.id, '已确认停止');
        }
        else tickets.effect(`cancel-reconcile:${a.id}`, 'send_cancel', { assignmentId: a.id, ticketId: a.ticket_id });
      } else if (a.status === 'starting' && !tickets.session(a.session_id).external_id) {
        // 尚未建 Session，pending start 可安全重试；不伪造已启动。
      } else {
        if (a.process_group_id && !confirmExit(a, true)) {
          reconcileProcessLoss(tickets, a.id);
          notify(a.id, '无法确认旧工人进程组已退出，未续跑');
          continue;
        }
        recoverAssignment(tickets, a.id, notify);
      }
    }
  })();
}
