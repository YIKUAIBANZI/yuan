import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { forgetReferences } from '../../src/memory/forget.ts';
import { MemoryRepo } from '../../src/memory/repo.ts';
import { product } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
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

test('流水范围和历史改写对同一行算不算引用了事件，结论一样', () => {
  const rows = history();
  expect(rows).toHaveLength(100);
  expect(rows.filter(r => r.history).length).toBeGreaterThan(0);
  expect(rows.filter(r => r.history !== r.scope)).toEqual([]);
});

test('忘掉一个仓库的一条经验，别的仓库同编号的那条还在', () => {
  const f = forgetRig(); const other = '# /b\n- 先装依赖 <!-- m:rn1 tkt:t2 at:2026-11-01 -->\n';
  f.writer.writeRepoNotes('repos/a.md', '# /a\n- 暗号甲要先跑 <!-- m:rn1 tkt:t1 at:2026-11-01 -->\n', []);
  f.writer.writeRepoNotes('repos/b.md', other, []);
  f.forget(['暗号甲']);
  expect(f.writer.readMemory('repos/a.md').text).not.toContain('暗号甲');
  expect(f.writer.readMemory('repos/b.md').text).toBe(other);
});
