import { expect, test } from 'vitest';
import { actionLabel } from '@yuan/shared';
import { resultDigest } from '../../src/ledger/worker-results.ts';
import { waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';
import { forAll, product } from './kit.ts';

const RESULTS = [null, '{"ok":true}', '{"ok":false,"reason":"没点着"}', '{"ok":null}', '{"ok":false,"redo":true}', '读不出'] as const;
const combos = [...product(['approved', 'denied', 'pending'] as const, [false, true], RESULTS)];
const LINE = '你批准后 core 已执行：';

test('交给元的摘要只列、并且列全批了且执行成功的动作', async () => {
  let listed = 0; let none = 0;
  await forAll((d) => ({ rows: d.bool() ? combos : d.list((x) => x.pick(combos), 0, 6), named: d.bool() }), async ({ rows, named }) => {
    const r = rig();
    await r.startWorker();
    const want: string[] = [];
    for (const [i, [status, ran, result]] of rows.entries()) {
      const tool = `tool.t${i}x`;
      r.f.ledger.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status,executed_at,exec_result) VALUES(?,?,'worker_permission',?,?,?,?)")
        .run(`a${i}`, r.id, JSON.stringify({ action: named ? 'external_tool' : 'push', ...(named && { tool }) }), status, ran ? 'x' : null, result);
      if (status === 'approved' && ran && result === '{"ok":true}') want.push(named ? tool : actionLabel('push'));
    }
    const a = r.f.latest().id;
    r.rounds[0]?.end();
    const body = () => r.rows<{ body: string }>('SELECT body FROM inbound WHERE id=?', `worker:${a}:final`)[0]?.body;
    await waitFor(() => body() !== undefined);
    const digest = resultDigest(body() as string);
    const line = digest.split('\n').find((l) => l.startsWith(LINE));
    if (want.length) { expect(line).toBe(LINE + want.join('、')); listed++; } else { expect(line).toBeUndefined(); none++; }
  }, { runs: 4 });
  expect(listed).toBeGreaterThan(0);
  expect(none).toBeGreaterThan(0);
});
