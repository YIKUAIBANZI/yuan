// 哪些旧测试算被删改。
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { git } from '../../src/workers/worktree.ts';
import { tamperedTests } from '../../src/verify/index.ts';
import { forAll, type Draw } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const commit = (cwd: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c']); };
function repo(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prop-te-')); dirs.push(cwd);
  git(cwd, ['init', '-q']);
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); }
  commit(cwd);
  return { cwd, baseline: git(cwd, ['rev-parse', 'HEAD']) };
}

const TESTS = ['test/a.test.ts', 'src/b.spec.ts', 'tests/带 空格.py'];
const OTHER = 'src/main.ts';
const lines = (name: string) => Array.from({ length: 6 }, (_, i) => `${name} line ${i}`);
type Edit = { file: number; kind: 'none' | 'insert' | 'delete' | 'change' | 'remove' | 'binary' | 'empty' | 'add-new'; at: number };
const edits = (d: Draw): Edit[] => d.list(() => ({ file: d.int(0, TESTS.length), kind: d.pick(['none', 'insert', 'insert', 'delete', 'change', 'remove', 'binary', 'empty', 'add-new'] as const), at: d.int(0, 6) }), 1, 4);
const subsequence = (old: string[], now: string[]) => { let i = 0; for (const l of now) if (l === old[i]) i++; return i === old.length; };

it('基线里的测试文件只有原有行被删改时才算篡改，只加行和新文件不算', async () => {
  const all = [...TESTS, OTHER];
  const r = repo(Object.fromEntries(all.map((f) => [f, `${lines(f).join('\n')}\n`])));
  const seen = { flagged: 0, clean: 0, inserted: 0 };
  await forAll(edits, (ops) => {
    git(r.cwd, ['reset', '-q', '--hard', r.baseline]); git(r.cwd, ['clean', '-qfd']);
    // 模型：每个基线文件现在还剩什么；null 表示原路径没了。
    const now = new Map<string, string[] | null | 'binary'>(all.map((f) => [f, lines(f)]));
    ops.forEach((op, n) => {
      const path = all[op.file] as string; const current = now.get(path);
      if (op.kind === 'add-new') { writeFileSync(join(r.cwd, `test/new${n}.test.ts`), 'new\n'); return; }
      if (!Array.isArray(current) || op.kind === 'none') return;
      const next = [...current];
      if (op.kind === 'remove') { rmSync(join(r.cwd, path)); now.set(path, null); return; }
      if (op.kind === 'binary') { writeFileSync(join(r.cwd, path), Buffer.from([0, 1, 2, n])); now.set(path, 'binary'); return; }
      if (op.kind === 'insert') next.splice(op.at, 0, `added ${n}`);
      if (op.kind === 'delete') next.splice(op.at % (next.length || 1), 1);
      if (op.kind === 'change') next[op.at % (next.length || 1)] = `changed ${n}`;
      if (op.kind === 'empty') next.length = 0;
      writeFileSync(join(r.cwd, path), next.map((l) => `${l}\n`).join('')); now.set(path, next);
    });
    commit(r.cwd);
    const want = TESTS.filter((f) => { const v = now.get(f); return !Array.isArray(v) || !subsequence(lines(f), v); }).sort();
    expect(tamperedTests(r.cwd, r.baseline).sort()).toEqual(want);
    if (want.length) seen.flagged++; else seen.clean++;
    if (!want.length && TESTS.some((f) => (now.get(f) as string[]).length > 6)) seen.inserted++;
  }, { runs: 35, seed: 7 });
  expect(seen.flagged).toBeGreaterThan(10);
  expect(seen.inserted).toBeGreaterThan(1);
});

it.fails('把旧测试文件改名也算删改了它（现状：test/a.test.ts 改名成 test/moved.test.ts 不被标记）', () => {
  const r = repo({ 'test/a.test.ts': `${lines('a').join('\n')}\n` });
  renameSync(join(r.cwd, 'test/a.test.ts'), join(r.cwd, 'test/moved.test.ts')); commit(r.cwd);
  expect(tamperedTests(r.cwd, r.baseline)).toEqual(['test/a.test.ts']);
});
