import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { forgetReferences } from '../../src/memory/forget.ts';
import { MemoryRepo } from '../../src/memory/repo.ts';
import { product } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';

vi.setConfig({ testTimeout: 30000 });
const ID = 'evt-mac-000012';
const AROUND = ['', ' ', '中', 'a', '0', '_', '-', ':', '，', 'src:'];

// 历史那边不另写正则：真跑一遍 filter-repo，看哪几行被换掉。
function history() {
  const f = forgetRig();
  const cases = [...product(AROUND, AROUND)];
  const lines = cases.map(([a, b], i) => `${i}| ${a}${ID}${b} |`);
  writeFileSync(join(f.dataDir, 'memory', 'cases.md'), `${lines.join('\n')}\n`);
  const repo = new MemoryRepo(f.dataDir, () => {}, () => new Date());
  repo.forgetCommit('cases'); repo.forgetFilterHistory(['不会出现的词'], [ID]);
  const after = repo.read('cases.md').text.split('\n');
  const ref = forgetReferences([ID]);
  return cases.map(([before, behind], i) => ({ before, behind, history: after[i] === '[已忘掉]', scope: ref(lines[i] as string) }));
}

test.fails('流水范围和历史改写对同一行算不算引用了事件，结论一样', () => {
  const rows = history();
  expect(rows).toHaveLength(100);
  expect(rows.filter(r => r.history).length).toBeGreaterThan(0);
  expect(rows.filter(r => r.history !== r.scope)).toEqual([]);
});
