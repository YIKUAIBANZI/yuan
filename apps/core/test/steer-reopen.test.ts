import { expect, it } from 'vitest';
import { stageReports, statusText } from '../src/ledger/reports.ts';
import { present } from './helpers.ts';
import { commit, inprocFixture } from './inproc-fixture.ts';
// 做完的票被点名补一句：同一会话、同一分支接着做，做完重新核实；没点名时已结束的票仍不算候选。
function fixture() {
  const f = inprocFixture();
  return { ...f, said: () => statusText(present(f.tickets.get(f.ticket.id))),
    doneFacts: () => { stageReports(f.ledger, Date.now()); return f.ledger.db.prepare("SELECT COUNT(*) AS n FROM report_facts WHERE ticket_id=? AND category='done'").get(f.ticket.id) as { n: number }; } };
}
async function finished() {
  const f = fixture();
  expect(await f.run()).toBe('start_assignment');
  const cwd = present(f.inputs.at(-1)).cwd; commit(cwd); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  return { f, cwd };
}
it('点名做完的票补一句：重新打开，同一会话同一分支接着做，做完重新核实', async () => {
  const { f, cwd } = await finished();
  const sessionId = f.latest().session_id;
  expect(f.said()).toBe('完成了');
  expect(f.doneFacts().n).toBe(1);
  const r = await f.steer('再加一个函数', f.ticket.id);
  expect(r).toMatchObject({ status: 'recorded', next: '这单已完成，现在重新打开：工人在同一单、同一分支上接着做，做完重新核实。' });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'open', outcome: null, accepted_at: null });
  expect(f.said()).toBe('等待开工');
  expect(f.ledger.db.prepare("SELECT 1 FROM feedback WHERE target_id=? AND signal='reopen'").get(f.ticket.id)).toBeTruthy();
  expect(await f.run()).toBe('send_steer');
  expect(await f.run()).toBe('resume');
  const input = present(f.inputs.at(-1));
  expect(f.inputs).toHaveLength(2);
  expect(input.externalId).toBe('fake-session');
  expect(input.cwd).toBe(cwd);
  expect(input.prompt).toContain('再加一个函数');
  expect(f.latest().session_id).toBe(sessionId);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('running');
  expect(f.said()).toBe('在执行');
  commit(cwd); await f.end();
  expect(f.runTest).toHaveBeenCalledTimes(2);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.said()).toBe('完成了');
  expect(f.doneFacts().n).toBe(2);
});
it('不点名时已结束的票不算候选', async () => {
  const { f } = await finished();
  expect(await f.steer('再加一个函数')).toMatchObject({ code: 'no_task' });
  expect(f.tickets.get(f.ticket.id)?.status).toBe('ended');
});
it.each(['cancelled', 'failed', 'end'] as const)('%s 的票点名也不重开', async (outcome) => {
  const { f } = await finished();
  f.ledger.db.prepare('UPDATE tickets SET outcome=? WHERE id=?').run(outcome, f.ticket.id);
  expect(await f.steer('再加一个函数', f.ticket.id)).toMatchObject({ ok: false, code: 409, text: '任务已结束' });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome });
});
