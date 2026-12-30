// 测试超时算没判成。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { CompletionCriterion } from '@yuan/shared';
import { git } from '../../src/workers/worktree.ts';
import { verifyCompletion } from '../../src/workers/completion.ts';
import { verify } from '../../src/verify/index.ts';
import { everyOne } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } };
const commit = (cwd: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c']); };
const FILES = ['a.test.js', 'b.test.js', 'test/c.test.js'];
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prop-co-')); dirs.push(cwd);
  git(cwd, ['init', '-q', '-b', 'main']);
  put(cwd, { 'mod.js': 'old\n', 'verify-levels.yaml': 'small_files: 99\nsmall_lines: 999\ncommands:\n  affected: run-affected\nrules:\n  - { level: 1, why: code, paths: ["**"] }\n' }); commit(cwd);
  const baseline = git(cwd, ['rev-parse', 'HEAD']);
  git(cwd, ['checkout', '-q', '-b', 'yuan/t']);
  put(cwd, { 'mod.js': 'new\n', ...Object.fromEntries(FILES.map((f) => [f, 't\n'])) }); commit(cwd);
  return { cwd, baseline };
}
type Result = 'pass' | 'fail' | 'timeout' | 'sandbox_error';
const RESULTS: Result[] = ['pass', 'fail', 'timeout', 'sandbox_error'];
const failing = (files: string[]) => `${files.map((f) => ` FAIL  ${f} > x`).join('\n')}\n Test Files  ${files.length} failed (3)\n`;
async function judge(r: { cwd: string; baseline: string }, criteria: CompletionCriterion[], run: (command: string) => { result: Result; outputTail: string }, testCommand = 'npx vitest run') {
  return verifyCompletion({ criteria, cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand, signal: new AbortController().signal,
    run: async (command) => ({ exitCode: null, ...run(command) }) });
}

it('任何一遍测试超时都记没判成、交主人，不当没过', async () => {
  const r = repo(); let paths = 0; let timeouts = 0;
  for (const criterion of ['tests_prove', 'tests_pass'] as const) {
    // 按实际被要求跑的次数把结果序列展开，走遍能走到的每条路。
    const queue: Result[][] = [[]];
    while (queue.length) {
      const script = queue.pop() as Result[]; let calls = 0; let short = false;
      const evidence = await judge(r, [criterion], () => {
        const next = script[calls++];
        if (next === undefined) short = true;
        const result = next ?? 'pass';
        return { result, outputTail: result === 'fail' ? failing(['a.test.js']) : ' Test Files  3 passed (3)\n' };
      });
      if (short) { queue.push(...RESULTS.map((x) => [...script, x])); continue; }
      paths++;
      const status = evidence.verification[0]?.status;
      if (script.includes('timeout')) { timeouts++; expect([criterion, script, status]).toEqual([criterion, script, 'unknown']); }
      if (status === 'fail') expect(script.some((x) => x === 'fail' || x === 'sandbox_error')).toBe(true);
    }
  }
  expect(paths).toBeGreaterThan(14);
  expect(timeouts).toBeGreaterThan(5);
});

it('验收命令超时记存疑，不记没过', async () => {
  const outcomes = await Promise.all([true, false].flatMap((timedOut) => [0, 1, null].map(async (exit) => {
    const report = await verify({ checks: [{ kind: 'command', cmd: 'x' }], evidence: { criteria: [], verification: [], test_output_tail: '', test_files_changed: [], git_status: '' }, cwd: '/', baseline: 'HEAD', allowTestEdits: true, run: async () => ({ exit, tail: '', timedOut }) });
    return { timedOut, exit, verdict: report.verdict };
  })));
  expect(everyOne(outcomes, ({ timedOut, exit, verdict }) => expect(verdict).toBe(timedOut ? 'unknown' : exit === 0 ? 'pass' : 'fail'))).toBe(6);
});
