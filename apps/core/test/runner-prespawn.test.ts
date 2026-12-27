import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git } from '../src/workers/worktree.ts';
import { inprocFixture } from './inproc-fixture.ts';
// 工人还没起就失败（worktree 被工人切走了分支）不是连接中断：照实失败，不连着「续跑」三次把原因吃掉。
it('nudge resume that fails before spawn ends the assignment with the real error', async () => {
  const f = inprocFixture();
  // 实测里工人切到的是别的票早就有的分支，所以对账看不到新 ref，走的是催促。
  git(join(f.d, 'repo'), ['branch', 'other']);
  expect(await f.run()).toBe('start_assignment');
  const first = f.latest(); const cwd = f.tickets.session(first.session_id).cwd as string;
  git(cwd, ['switch', 'other']);
  await f.end();
  const nudge = f.latest(); expect(nudge.id).not.toBe(first.id); expect(nudge.status).toBe('queued');
  expect(await f.run()).toBe('resume');
  expect(f.tickets.assignment(nudge.id)).toMatchObject({ status: 'failed', error: '已有 worktree 与任务分支不符' });
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM worker_events w JOIN assignments a ON a.id=w.assignment_id WHERE a.ticket_id=? AND w.kind='unknown'").get(f.ticket.id)).toEqual({ n: 0 });
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE ticket_id=? AND status='queued'").get(f.ticket.id)).toEqual({ n: 0 });
  expect(f.inputs).toHaveLength(1);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('ended');
});
