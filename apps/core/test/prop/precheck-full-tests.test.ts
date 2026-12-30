import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { precheck } from '../../src/policy/precheck.ts';
import { testWorkers } from '../helpers.ts';
import { everyOne, product } from './kit.ts';

const repo = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-precheck-')));
execFileSync('git', ['init', '-q'], { cwd: repo });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const ALL = ['new_commit', 'clean_tree', 'tests_prove', 'tests_pass'] as const;
const subsets = Array.from({ length: 16 }, (_, m) => ALL.filter((_c, i) => m & (1 << i)));
// 仓库默认标准：空、现行、旧写法里带全量的两种。每个例子要起 git，不全乘。
const configured: (typeof ALL)[number][][] = [[], ['new_commit', 'clean_tree', 'tests_prove'], ['tests_pass'], [...ALL]];

it('任意配置和派工输入下，全量测试只在点名时进完成标准', () => {
  let named = 0; let unnamed = 0;
  const n = everyOne(product(configured, [...subsets, undefined], ['command', 'none', 'exempt']), ([defaults, completion, mode]) => {
    const workers = testWorkers({ fake: { adapter: 'acp', agent: 'claude', executable: 'x' } });
    workers.completion.default_code_criteria = [...defaults];
    workers.repo_test_commands = mode === 'command' ? { [repo]: 'true' } : {};
    workers.repo_test_exempt = mode === 'exempt' ? { [repo]: '没有测试' } : {};
    const out = precheck({ worker: 'fake', repo, ...(completion && { completion: [...completion] }) }, workers);
    if (!out.ok) { expect(completion).toContain('tests_pass'); expect(mode).not.toBe('command'); return; }
    const want = completion?.includes('tests_pass') ?? false;
    expect(out.completion.includes('tests_pass')).toBe(want);
    if (want) named++; else unnamed++;
  });
  expect(n).toBe(4 * 17 * 3);
  expect(named).toBe(4 * 8);
  expect(unnamed).toBeGreaterThan(80);
});
