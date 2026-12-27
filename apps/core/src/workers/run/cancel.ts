import { confirmProcessExit } from '../../ledger/reconcile.ts';
import { cancelTicketPermissions } from '../pending-permissions.ts';
import { finish } from './report.ts';
import { CANCEL_GRACE_MS, type RunnerState } from './state.ts';
export async function cancel(run: RunnerState, id: string): Promise<string> {
  const a = run.tickets.assignment(id); if (a.status !== 'stop_requested') return 'Assignment 已结束';
  cancelTicketPermissions(run.options.ledger,a.ticket_id);
  const verification = run.verifying.get(id);
  if (verification) {
    verification.abort();
    await run.finishing.get(id);
    return '已送达工人';
  }
  const h = run.active.get(id);
  if (h) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 停得体面不成没关系，下面照样杀进程。
    try { await Promise.race([(async () => { await h.cancel(); await h.result; })().catch(() => {}), new Promise<void>((resolve) => { timer = setTimeout(resolve, run.options.cancelGraceMs ?? CANCEL_GRACE_MS); })]); }
    finally { clearTimeout(timer); }
    await h.kill();
    if (run.tickets.assignment(id).status === 'stop_requested') finish(run, id, 'stopped', '终止后已确认工人退出');
  } else if ((run.options.confirmExit ?? confirmProcessExit)(a, true)) { finish(run, id, 'stopped', '已确认工人退出'); return '工人已退出，未发送'; }
  else throw new Error('未能确认工人退出');
  return '已送达工人';
}
