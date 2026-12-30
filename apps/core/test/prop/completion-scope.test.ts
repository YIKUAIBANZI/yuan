// 核实按交上来的东西定要跑什么、用什么命令跑。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { git } from '../../src/workers/worktree.ts';
import { verifyCompletion } from '../../src/workers/completion.ts';
import { forAll, type Draw } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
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

it('只有改动全是文档时才不跑测试直接过，点名全量或混进一个别的文件就照常跑', async () => {
  const r = repo(); const seen = { docs: 0, code: 0, named: 0 };
  const gen = (d: Draw) => ({
    files: d.list(() => `${d.pick(['', 'docs/', 'src/', 'x/docs/', 'docsite/'])}${d.pick(['a.md', 'b.ts', 'c.mdx', 'e.markdown', 'f.test.ts', 'g.txt', 'md', 'h.md.js'])}`, 1, 3),
    named: d.pick([false, false, true]),
  });
  await forAll(gen, async ({ files, named }) => {
    const baseline = start(r, {}, Object.fromEntries(files.map((f) => [f, 'x\n'])));
    const docs = files.every((f) => /\.(md|mdx|markdown)$/.test(f) || f.split('/').slice(0, -1).includes('docs'));
    let ran = 0;
    const evidence = await verifyCompletion({ criteria: ['tests_pass'], cwd: r.cwd, baseline, branch: 'yuan/t', ignore: [], testCommand: 'npm test', signal: new AbortController().signal,
      floors: named ? [{ level: 2, why: '派工点名了全量测试' }] : [], run: async () => { ran++; return { result: 'pass', exitCode: 0, outputTail: '' }; } });
    expect(ran).toBe(docs && !named ? 0 : 1);
    expect(evidence.verification[0]?.status).toBe('pass');
    if (!docs) seen.code++; else if (named) seen.named++; else seen.docs++;
  }, { runs: 22, seed: 11 });
  expect(Math.min(seen.docs, seen.code, seen.named)).toBeGreaterThan(1);
});
