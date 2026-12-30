// git 出错时记下的原因。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { CompletionCriterion } from '@yuan/shared';
import { forAll, type Draw } from './kit.ts';

const fault = vi.hoisted(() => ({ at: -1, seen: 0, message: '' }));
vi.mock('../../src/workers/worktree.ts', async (original) => {
  const real = await original<typeof import('../../src/workers/worktree.ts')>();
  return { ...real, git: (...args: Parameters<typeof real.git>) => { if (fault.seen++ === fault.at) throw new Error(fault.message); return real.git(...args); } };
});
const { git } = await import('../../src/workers/worktree.ts');
const { verifyCompletion } = await import('../../src/workers/completion.ts');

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
async function judge(r: { cwd: string; baseline: string }, criteria: CompletionCriterion[], run: (command: string) => { result: Result; outputTail: string }, testCommand = 'npx vitest run') {
  return verifyCompletion({ criteria, cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand, signal: new AbortController().signal,
    run: async (command) => ({ exitCode: null, ...run(command) }) });
}

it('核实中任何一次 git 出错，没过的原因里都带着原始错误的首行', async () => {
  const r = repo(); let caught = 0;
  const WORDS = ['fatal: ', 'index.lock', ' 已存在', 'bad object ', 'Permission denied', ':', '（）', "'x'"] as const;
  await forAll((d: Draw) => ({ at: d.int(0, 24), message: `E${d.text(WORDS, 5)}\nsecond line` }), async ({ at, message }) => {
    git(r.cwd, ['checkout', '-q', '-f', 'yuan/t']);
    Object.assign(fault, { at, seen: 0, message });
    let evidence;
    try { evidence = await judge(r, ['new_commit', 'clean_tree', 'tests_prove'], (c) => ({ result: c.includes('affected') || git(r.cwd, ['status', '--porcelain']) === '' ? 'pass' : 'fail', outputTail: '' })); }
    finally { fault.at = -1; }
    const failed = evidence.verification.filter((v) => v.status === 'fail' && v.reason.includes('git 出错'));
    for (const v of failed) expect(v.reason).toContain(message.split('\n')[0]);
    caught += failed.length;
  }, { runs: 18, seed: 3 });
  expect(caught).toBeGreaterThan(5);
});

it.fails('git 出错时记下的原因里有 git 自己报的那句 fatal（现状只剩 Command failed: git …）', async () => {
  const r = repo();
  const evidence = await judge({ cwd: r.cwd, baseline: 'deadbeef' }, ['new_commit'], () => ({ result: 'pass', outputTail: '' }));
  expect(evidence.verification[0]?.reason).toContain('fatal');
});
