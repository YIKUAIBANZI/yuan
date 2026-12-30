import type { Steer } from '@yuan/shared';
import type { Ledger } from '../../ledger/db.ts';
import { confirmProcessExit } from '../../ledger/reconcile.ts';
import { EffectDeferred } from '../../ledger/effects.ts';
import { isPaused, isPausing } from '../../ledger/pause.ts';
import { newId } from '../../ledger/ids.ts';
import { reopenRecoveryCards } from '../../ledger/inbox.ts';
import { CANCEL_GRACE_MS, type RunnerState } from './state.ts';
export const dbSteersPending=(ledger:Ledger,id:string)=>!!ledger.db.prepare("SELECT 1 FROM steers WHERE assignment_id=? AND status='recorded'").get(id);
export function adoptSteers(run: RunnerState, id: string): void {
  // 采纳仅表示工人开始处理新回合，绝不证明工人照做或任务已完成。
  const changed = run.options.ledger.db.prepare("UPDATE steers SET status='adopted',adopted_at=? WHERE assignment_id=? AND status='delivered'").run(new Date().toISOString(), id).changes;
  if (changed)
    run.update(run.tickets.assignment(id).ticket_id);
}
export function failSteers(run: RunnerState, ticketId: string, reason: string): void {
  run.options.ledger.db.prepare("UPDATE steers SET status='failed',reason=? WHERE ticket_id=? AND status IN ('recorded','cancelling')").run(reason, ticketId);
  reopenRecoveryCards(run.options.ledger, ticketId);
  run.update(ticketId);
}
export async function sendSteer(run: RunnerState, ticketId: string): Promise<string> {
  const db = run.options.ledger.db;
  const t = run.tickets;
  const rows = () => db.prepare("SELECT * FROM steers WHERE ticket_id=? AND status IN ('recorded','cancelling') ORDER BY rowid").all(ticketId) as Steer[];
  if (!rows().length)
    return '补充已处理';
  const ticket = t.get(ticketId);
  let a = t.latest(ticketId);
  if (!ticket || !a) {
    failSteers(run, ticketId, '没有可恢复的 Assignment');
    return '无法转交';
  }
  if (isPausing(a)) throw new EffectDeferred('等工人停下再接着做', 1000);
  if (isPaused(ticket, a)) {
    // 只有暂停以后补的话才算让他接着做；暂停前那句的转交是重启后重放的，不能反过来叫醒工人，留到点继续时带上。
    const since = db.prepare(`SELECT 1 FROM steers s JOIN effects e ON e.op_id='steer:'||s.id WHERE s.ticket_id=? AND s.status='recorded'
      AND e.rowid>(SELECT MIN(rowid) FROM effects WHERE kind='send_cancel' AND json_extract(payload,'$.assignmentId')=?)`).get(ticketId, a.id);
    if (!since) return '主人暂停了，继续时带上';
    t.resume(ticketId); run.update(ticketId); run.options.wakeEffects();
    return '补充已记下';
  }
  if (a.status === 'stop_requested' || ticket.outcome === 'cancelled') {
    db.prepare("UPDATE steers SET status='dropped',reason='任务已停止，未转给工人' WHERE ticket_id=? AND status IN ('recorded','cancelling')").run(ticketId);
    run.update(ticketId);
    return '任务已停止，未转给工人';
  }
  if (ticket.status === 'ended') {
    failSteers(run, ticketId, '任务已结束');
    return '任务已结束';
  }
  // 已排着一轮（首次开工退避中、催促、恢复或上一句补充）时捎进这一轮：同一会话不能并发两轮，首次开工也还没有 external_id。
  if (['queued', 'starting'].includes(a.status) && db.prepare("SELECT 1 FROM effects WHERE kind IN ('start_assignment','resume') AND status='pending' AND json_extract(payload,'$.assignmentId')=?").get(a.id)) {
    db.prepare("UPDATE steers SET assignment_id=? WHERE ticket_id=? AND status='recorded'").run(a.id, ticketId);
    return '补充等待新回合';
  }
  const session = t.session(a.session_id);
  if (!session.external_id) {
    failSteers(run, ticketId, '没有 external_id，不能续跑');
    return '无法续跑';
  }
  const verifying = run.verifying.get(a.id);
  if (verifying) {
    const verifyingId = a.id;
    db.transaction(() => {
      db.prepare("UPDATE assignments SET cancel_kind='steer' WHERE id=?").run(verifyingId);
      db.prepare("UPDATE steers SET status='cancelling' WHERE ticket_id=? AND status='recorded'").run(ticketId);
    })();
    verifying.abort();
    await run.finishing.get(a.id);
  }
  const handle = verifying ? undefined : run.active.get(a.id);
  if (handle && !['completed', 'failed', 'stopped'].includes(a.status)) {
    const cancellingId = a.id;
    db.transaction(() => {
      db.prepare("UPDATE assignments SET cancel_kind='steer' WHERE id=? AND status<>'stop_requested'").run(cancellingId);
      db.prepare("UPDATE steers SET status='cancelling',assignment_id=? WHERE ticket_id=? AND status='recorded'").run(cancellingId, ticketId);
    })();
    try {
      await handle.cancel();
    }
    catch { /* 连接可能刚随 end_turn 关闭；下面仍检查真实回执。 */
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 这一轮怎么错的由它自己的收尾记；这里只看停没停下。
    const result = await Promise.race([handle.result.catch(() => null), new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), run.options.cancelGraceMs ?? CANCEL_GRACE_MS);
    })]).finally(() => clearTimeout(timer));
    if (run.closing)
      return 'core 正在退出，等待恢复';
    if (t.assignment(a.id).status === 'stop_requested' || t.assignment(a.id).cancel_kind === 'pause' || t.get(ticketId)?.status === 'ended')
      return '停止优先';
    if (!result || !['cancelled', 'end_turn'].includes(result.stopReason)) {
      await handle.kill();
      await run.finishing.get(a.id);
      if (run.closing)
        return 'core 正在退出，等待恢复';
      // 真没等到它停下：工人没了，没人会再推这张票，交给主人。收尾时才停稳、或被主人按了停止暂停的，照下面走。
      // 进程组已经杀净，这一轮算结束；留着 unknown 的话，批准的动作一直等它停，也换不了人。
      if (t.assignment(a.id).status === 'unknown') {
        db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
        t.setState(ticketId, 'waiting_user', null);
        failSteers(run, ticketId, result ? '工人未确认 cancelled' : '取消超时，工人未确认停止');
        return '未转交';
      }
    }
    await run.finishing.get(a.id);
    // end_turn 与 cancel 竞争时，真实回执且适配器已退出进程：按回合已结束走 resume，不伪造 cancelled。
  }
  else if (['running', 'starting', 'unknown'].includes(a.status)) {
    if (!(run.options.confirmExit ?? confirmProcessExit)(a, true)) {
      // 杀不掉也没人会再推它，交给主人；轮次留在 unknown，免得旧工人还活着就换人或执行批准的动作。
      t.setState(ticketId, 'waiting_user', null);
      failSteers(run, ticketId, '无法确认旧工人退出，未续跑');
      return '未转交';
    }
    db.prepare("UPDATE assignments SET status='completed',cancel_kind='steer',ended_at=? WHERE id=?").run(new Date().toISOString(), a.id);
  }
  a = t.latest(ticketId) ?? a;
  // 等工人停下的这会儿主人按了停止或暂停。
  if (a.status === 'stop_requested' || a.cancel_kind === 'pause' || !rows().length)
    return '停止优先';
  db.transaction(() => {
    const id = newId('asg');
    db.prepare('INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,?)').run(id, ticketId, a.session_id, a.worker, a.node_id, 'queued');
    db.prepare("UPDATE steers SET status='recorded',assignment_id=? WHERE ticket_id=? AND status IN ('recorded','cancelling')").run(id, ticketId);
    t.effect(`steer-resume:${id}`, 'resume', {
      assignmentId: id, ticketId, steer: true
    });
  })();
  run.update(ticketId);
  run.options.wakeEffects();
  return '补充已记下';
}
