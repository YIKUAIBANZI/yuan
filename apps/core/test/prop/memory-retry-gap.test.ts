import { expect, test, vi } from 'vitest';
import { startLane } from '../../src/memory/lane.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const MIN = 60_000;
/** 上一次尝试之后过几分钟拍一下；中间的点专挑会提早放行的。 */
const PROBES = [1, 4, 5, 14, 15, 29, 30, 59, 60, 90];

test('整理和仓库经验连着失败时越隔越久、至少五分钟，成了一次就复位', async () => {
  const seen = { retries: 0, resets: 0, long: 0 };
  await forAll(d => ({ job: d.pick(['consolidate', 'repo_notes'] as const), outcomes: d.list(x => x.int(0, 3) === 0, 9, 11) }), async ({ job, outcomes }) => {
    const f = memoryFixture(); f.writer.user('中文'); f.config.memory.consolidate_daily_max = 1000;
    let clock = Date.now() + 120 * MIN; const tried: number[] = [];
    const fake = async () => {
      const ok = outcomes[tried.length] ?? true; tried.push(clock);
      // 整理自己记账，别的任务由调度记。
      if (job === 'consolidate') f.ledger.db.prepare("INSERT INTO consolidation_runs(id,device_id,day,variant,model,status,from_seq,to_seq,event_ids,started_at,finished_at) VALUES(?,'mac','2026-11-08','purpose','router',?,0,0,'[]',?,?)")
        .run(`r${tried.length}`, ok ? 'ok' : 'failed', new Date(clock).toISOString(), new Date(clock).toISOString());
      return { status: ok ? 'ok' as const : 'failed' as const, changes: 0, lines: [] };
    };
    const lane = startLane({ ...f, env: {}, now: () => new Date(clock), online: async () => true, jobs: { [job]: fake }, intervalMs: 1e9 });
    try {
      await lane.tick();
      for (let i = 1; i < outcomes.length; i++) {
        const last = tried[i - 1] as number;
        for (const probe of PROBES) { clock = last + probe * MIN; await lane.tick(); if (tried.length > i) break; }
      }
    } finally { await lane.stop(); }
    expect(tried).toHaveLength(outcomes.length);
    let previous = 0;
    for (let i = 1; i < tried.length; i++) {
      const gap = ((tried[i] as number) - (tried[i - 1] as number)) / MIN;
      if (outcomes[i - 1]) { expect(gap, `第 ${i} 次：上次成了`).toBe(1); previous = 0; if (i > 1 && !outcomes[i - 2]) seen.resets++; continue; }
      expect(gap, `第 ${i} 次`).toBeGreaterThanOrEqual(Math.max(5, previous));
      expect(gap).toBeLessThanOrEqual(60);
      if (previous) seen.retries++;
      if (gap > 5) seen.long++;
      previous = gap;
    }
  }, { runs: 2, seed: 2 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(1);
});
