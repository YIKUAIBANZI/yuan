import { expect, test } from 'vitest';
import { WorkerResumeError, WorkerUpstreamError } from '../../src/workers/acp-adapter.ts';
import { waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';

test.each([[true, 'queued'], [false, 'failed']] as const)('接会话被拒时网没通（%s）就再试，网通着才算会话丢了', async (cut, status) => {
  const r = rig({ onStart: (_input, n) => { if (n === 2) throw new WorkerResumeError('接不回会话'); } });
  await r.startWorker();
  r.rounds[0]?.fail(cut ? new WorkerUpstreamError('断了') : new Error('崩了'));
  await waitFor(() => r.pending('resume'), 3000);
  r.f.ledger.db.prepare("UPDATE effects SET next_at='1970' WHERE kind='resume'").run();
  await r.f.execute('resume');
  expect(r.f.latest().status).toBe(status);
  expect(r.ticket().status === 'ended' || r.ticket().status === 'waiting_user').toBe(!cut);
});

test.each([1, 3])('续跑时工人连着 %i 次起不来，补充一直带着，用完次数后以原话收尾', async (times) => {
  const r = rig({ onStart: (_input, n) => { if (n > 1 && n <= 1 + times) throw new Error('握手超时 XYZ'); } });
  await r.startWorker();
  r.rounds[0]?.fail(new Error('崩了'));
  await waitFor(() => r.pending('resume'), 3000);
  const a = r.f.latest();
  r.f.ledger.db.prepare("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES('s',?,'card','补充','recorded',?,'x','s')").run(r.id, a.id);
  // 崩溃那次已占一次。
  for (let i = 0; i < 2; i++) await r.f.execute('resume');
  if (times === 1) { await waitFor(() => r.f.latest().status === 'running', 3000); expect(r.rounds.at(-1)?.input.prompt).toContain('补充'); }
  else { expect(r.f.latest().status).toBe('failed'); expect(r.f.latest().error).toContain('握手超时 XYZ'); }
});
