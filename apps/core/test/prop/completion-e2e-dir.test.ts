// e2e 目录里的测试走哪条命令。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { git } from '../../src/workers/worktree.ts';
import { verifyCompletion } from '../../src/workers/completion.ts';
import { forAll, type Draw } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } };
const commit = (cwd: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c']); };
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prop-cs-')); dirs.push(cwd);
  git(cwd, ['init', '-q', '-b', 'main']); commit(cwd);
  return { cwd, base: git(cwd, ['rev-parse', 'HEAD']) };
}
function start(r: { cwd: string; base: string }, baseFiles: Record<string, string>, work: Record<string, string>) {
  git(r.cwd, ['checkout', '-q', '-f', 'main']); git(r.cwd, ['reset', '-q', '--hard', r.base]); git(r.cwd, ['clean', '-qfdx']);
  put(r.cwd, baseFiles); commit(r.cwd); const baseline = git(r.cwd, ['rev-parse', 'HEAD']);
  git(r.cwd, ['checkout', '-q', '-B', 'yuan/t']); put(r.cwd, work); commit(r.cwd);
  return baseline;
}

it('落在 playwright testDir 里的测试走 e2e 脚本，其余走单测，没有 e2e 脚本就记没证明', async () => {
  const r = repo(); const seen = { e2e: 0, unit: 0, noScript: 0 };
  const gen = (d: Draw) => {
    const dir = d.pick(['e2e', './e2e', 'e2e/', 'apps/web/e2e', './apps/web/e2e/', '.', '../e2e', null]);
    return { dir, script: d.pick([true, true, false]), quote: d.pick(["'", '"', '`']), config: d.pick(['ts', 'mjs']),
      files: [...new Set(d.list(() => `${d.pick(['e2e/', 'apps/web/e2e/', 'e2e2/', 'test/', '', 'apps/web/'])}${d.pick(['a', 'b'])}.spec.ts`, 1, 3))] };
  };
  await forAll(gen, async (c) => {
    const baseline = start(r, {
      ...(c.dir !== null && { [`playwright.config.${c.config}`]: `export default { testDir: ${c.quote}${c.dir}${c.quote} };\n` }),
      'package.json': JSON.stringify({ scripts: c.script ? { e2e: 'playwright test' } : {} }), 'mod.js': 'old\n',
    }, { 'mod.js': 'new\n', ...Object.fromEntries(c.files.map((f) => [f, 't\n'])) });
    const clean = c.dir?.replace(/^\.\//, '').replace(/\/$/, '');
    const root = clean && clean !== '.' && !clean.startsWith('..') ? `${clean}/` : null;
    const inE2e = c.files.filter((f) => root && f.startsWith(root));
    const unit = c.files.filter((f) => !inE2e.includes(f));
    const commands: string[] = [];
    const evidence = await verifyCompletion({ criteria: ['tests_prove'], cwd: r.cwd, baseline, branch: 'yuan/t', ignore: [], testCommand: 'pnpm test', signal: new AbortController().signal,
      run: async (command) => { commands.push(command); return { result: 'fail', exitCode: 1, outputTail: '' }; } });
    if (inE2e.length && !c.script) { seen.noScript++; expect(commands).toEqual([]); expect(evidence.verification[0]?.status).toBe('unknown'); return; }
    expect(commands).toHaveLength(1);
    const parts = (commands[0] as string).split(' && ').map((p) => p.replaceAll("'", '').split(' '));
    const of = (head: string) => parts.filter((p) => p.join(' ').startsWith(head)).flatMap((p) => p.slice(head.split(' ').length)).sort();
    expect(of('pnpm run e2e')).toEqual([...inE2e].sort());
    expect(of('pnpm test')).toEqual([...unit].sort());
    expect(parts.length).toBe(Number(!!inE2e.length) + Number(!!unit.length));
    if (inE2e.length) seen.e2e++; if (unit.length) seen.unit++;
  }, { runs: 18, seed: 2 });
  expect(Math.min(seen.e2e, seen.unit, seen.noScript)).toBeGreaterThan(1);
});
