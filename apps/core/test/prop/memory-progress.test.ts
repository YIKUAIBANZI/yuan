import { expect, test } from 'vitest';
import { consolidate, recoverConsolidation } from '../../src/memory/consolidate.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';

const OPS = ['say', 'tick', 'run', 'crash', 'fail', 'recover', 'revert'] as const;

test('整理、崩溃、恢复、撤回任意交错：进度只进不退，同一句话至多成功整理进一次', async () => {
  const f = memoryFixture();
  f.writer.ensureMemoryRepo();
  let device = 0;
  const hit = { ok: 0, crash: 0, fail: 0, revert: 0 };
  await forAll((d) => d.list((x) => x.pick(OPS), 2, 7), async (ops) => {
    // 每个例子换一台设备：进度和提交都按设备记，仓库不用重起。
    const id = `dev${++device}`;
    const config = { ...f.config, agent: { ...f.config.agent, device_id: id } };
    const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: id, timezone: config.timezone });
    const deps = { ...f, config, writer, env: { YUAN_TEST_KEY: 'fake' }, variant: 'purpose' as const };
    const progress = () => (f.ledger.db.prepare('SELECT last_consolidated_seq AS s FROM memory_progress WHERE device_id=?').get(id) as { s: number } | undefined)?.s ?? 0;
    const commits = () => writer.consolidationCommits().filter((c) => c.device === id);
    let last = 0; let said = writer.user('开头').event_id; let n = 0;
    for (const op of ['say', ...ops, 'recover'] as const) {
      if (op === 'say') said = writer.user(`第 ${++n} 件事`).event_id;
      else if (op === 'tick') writer.user('定时的提示词', 'thr-main', 'schedule:晨报');
      else if (op === 'recover') recoverConsolidation(deps);
      else if (op === 'revert') {
        const commit = commits()[0]?.commit;
        if (commit) try { writer.revertConsolidation(commit); hit.revert++; } catch { /* 撤过了或之后又改过 */ }
      } else {
        f.fake.plan.length = 0;
        f.fake.plan.push(...op === 'fail' ? Array.from({ length: 6 }, () => ({ status: 400 })) : [{ text: JSON.stringify({ actions: [{ op: 'add', kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text: `${id} 事实 ${said}`, src: [said] }] }) }]);
        const out = await consolidate({ ...deps, ...(op === 'crash' && { afterCommit: () => { throw new Error('崩了'); } }) });
        if (out.status === 'ok') hit.ok++;
        if (out.status === 'failed') hit[op === 'crash' ? 'crash' : 'fail']++;
      }
      expect(progress()).toBeGreaterThanOrEqual(last);
      last = progress();
    }
    const done = commits().flatMap((c) => c.run?.event_ids ?? []);
    expect(new Set(done).size).toBe(done.length);
    expect(progress()).toBeGreaterThanOrEqual(Math.max(0, ...commits().map((c) => c.to)));
  }, { runs: 7 });
  expect(Math.min(...Object.values(hit))).toBeGreaterThan(0);
});
