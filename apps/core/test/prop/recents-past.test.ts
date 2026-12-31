import { expect, test, vi } from 'vitest';
import { applyJot } from '../../src/recents/jot.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { forAll } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const TZ = 'Asia/Shanghai';
const now = new Date('2026-12-10T20:00:00+08:00');

test('主人聊天时，刚过去的事只进背景：不点名让元追问，也不记成问过', async () => {
  let listed = 0;
  await forAll((d) => d.list(() => ({ ago: d.int(0, 2), time: d.pick([undefined, '09:00', '15:00']) }), 1, 4), async (trips) => {
    const f = yuanFixture({ now: () => now });
    let past = 0;
    for (const [i, t] of trips.entries()) {
      const date = `2026-12-${String(10 - t.ago).padStart(2, '0')}`;
      applyJot(f.ledger, { op: 'add', text: `过去的事${i}号`, date, ...(t.time && { time: t.time }) }, { srcEventIds: [], timezone: TZ, now: new Date('2026-12-07T08:00:00+08:00'), manual: true });
      if (t.ago > 0 || t.time) past++;
    }
    f.fake.plan.push({ text: '在' });
    f.say('在吗');
    await f.yuan.settled();
    const body = f.fake.requests[0]?.body ?? '';
    if (past) { expect(body).toContain('过去的事'); listed++; }
    expect(body).not.toContain('顺口问一句');
    expect(f.ledger.db.prepare('SELECT count(*) AS n FROM recents WHERE asked_at IS NOT NULL').get()).toEqual({ n: 0 });
  }, { runs: 6 });
  expect(listed).toBeGreaterThan(3);
});
