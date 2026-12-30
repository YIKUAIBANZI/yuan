import { expect, it } from 'vitest';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';
import { takeoverRig } from './workers3-takeover-rig.ts';

// 现在还不成立：没做成的单另开新票时，交接包只带进度，不带主人中途补的话。
it.fails('失败的单换人接手（开工 → 补一句 → 失败 → 接手），新工人也看得到那句补话', async () => {
  const r = takeoverRig(); const { f } = r; const id = f.ticket.id;
  await r.run(id, 'start_assignment');
  await r.tool('steer_task', { ticket_id: id, text: '主人补话零号。' });
  await r.run(id, 'send_steer'); await r.run(id, 'resume');
  present(r.current()).end({ stopReason: 'max_tokens', lastMessage: '' }); await r.settle(id);
  expect(f.tickets.get(id)).toMatchObject({ status: 'ended', outcome: 'failed' });
  const next = await r.tool('takeover_task', { ticket_id: id, worker: 'other' });
  await r.run(next.ticket_id, 'start_assignment');
  expect(present(r.inputs.at(-1)).prompt).toContain('进度P2完');
  expect(present(r.inputs.at(-1)).prompt).toContain('主人补话零号。');
});

it('接手票照抄原票的完成标准、核实下限和路径', async () => {
  const r = takeoverRig(); const { f } = r;
  f.workers.repo_test_commands = { [f.repo]: 'true' };
  const seen = { verify: 0, paths: 0, completion: 0, taken: 0 };
  await forAll((g) => ({
    ...g.bool() && { completion: [...new Set(g.list(() => g.pick(['new_commit', 'clean_tree', 'tests_pass']), 1, 3))] },
    ...g.bool() && { verify_level: g.int(1, 4) },
    ...g.bool() && { paths: [...new Set(g.list(() => g.pick(['a', 'b/c', 'src', 'docs/x.md']), 1, 3))] },
    ...g.bool() && { allow_test_edits: true },
    same: g.bool(),
  }), async ({ same, ...fields }) => {
    const first = await r.tool('dispatch_task', { title: `m${seen.taken}`, goal: 'g', repo: f.repo, worker: 'fake', ...fields });
    expect(first.ok, first.reason).toBe(true);
    const a = present(f.tickets.latest(first.ticket_id));
    f.ledger.db.prepare("UPDATE assignments SET status='failed',error='坏了' WHERE id=?").run(a.id);
    f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(first.ticket_id);
    const next = await r.tool('takeover_task', { ticket_id: first.ticket_id, worker: same ? 'fake' : 'other' });
    expect(next.ok, next.text).toBe(true);
    const mandate = (id: string) => JSON.parse(present(f.tickets.get(id)).mandate) as Record<string, unknown>;
    const [was, now] = [mandate(first.ticket_id), mandate(next.ticket_id)];
    for (const key of ['completion', 'verify_level', 'paths', 'allow_test_edits']) expect(now[key], key).toEqual(was[key]);
    seen.taken++; if (fields.verify_level) seen.verify++; if (fields.paths) seen.paths++; if (fields.completion) seen.completion++;
  }, { runs: 40, seed: 3 });
  expect(seen.verify).toBeGreaterThan(10);
  expect(seen.paths).toBeGreaterThan(10);
  expect(seen.completion).toBeGreaterThan(10);
});
