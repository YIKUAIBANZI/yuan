import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { latestQuotas } from '../../src/metrics/quota-latest.ts';
import { forAll, type Draw } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-quota-'));
const ledger = new Ledger(dir);
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const NOW = Date.parse('2026-12-10T12:00:00Z'); const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const WINDOWS = { five_hour: 300, seven_day: 10080, hourly: 60 } as const;
const sample = (d: Draw) => {
  const window = d.pick(['five_hour', 'seven_day', 'hourly'] as const);
  const mins = WINDOWS[window];
  return { who: d.pick(['brain:claude', 'brain:codex', 'w-claude']), window, mins, age: d.int(0, mins * 2), resets: d.bool() ? d.int(-mins, mins) : null };
};

it('任意读数序列里，摆出来的每条读数要么还没到重置时间，要么不比自己的周期老', async () => {
  const seen = { shownByReset: 0, shownByAge: 0, hidden: 0 };
  await forAll((d) => d.list(sample, 0, 8), (samples) => {
    ledger.db.prepare('DELETE FROM quota_samples').run();
    const insert = ledger.db.prepare('INSERT INTO quota_samples (who,window,window_mins,used_pct,resets_at,at) VALUES (?,?,?,?,?,?)');
    samples.forEach((s, i) => insert.run(s.who, s.window, s.mins, i, s.resets === null ? null : iso(s.resets), iso(-s.age)));
    const out = latestQuotas(ledger, () => 'claude', new Date(NOW));
    for (const q of out) {
      const s = samples[q.used_pct] as (typeof samples)[number];
      if (s.resets !== null) { expect(s.resets).toBeGreaterThan(0); seen.shownByReset++; }
      else { expect(s.age).toBeLessThan(s.mins); seen.shownByAge++; }
    }
    // 反面：同一家同一周期里只要有一个来源最新一条还有效，就得摆出来。
    for (const s of samples) {
      const family = s.who === 'brain:codex' ? 'codex' : 'claude';
      const newest = samples.filter((o) => o.who === s.who && o.window === s.window).every((o) => o.age >= s.age);
      const alive = s.resets !== null ? s.resets > 0 : s.age < s.mins;
      if (newest && alive) expect(out.some((q) => q.family === family && q.window === s.window)).toBe(true);
      if (!alive) seen.hidden++;
    }
  }, { runs: 500 });
  expect(Math.min(seen.shownByReset, seen.shownByAge, seen.hidden)).toBeGreaterThan(50);
});
