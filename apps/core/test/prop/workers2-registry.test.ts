import { platform } from '../../src/platform/index.ts';
import { exec } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { repoTestCommand } from '../../src/workers/registry.ts';
import { testWorkers } from '../helpers.ts';
import { everyOne, forAll, product } from './kit.ts';

const root = mkdtempSync(join(tmpdir(), 'yuan-reg-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function repo(files: Record<string, string>): string {
  const d = join(root, String(n++)); mkdirSync(d);
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(d, path)), { recursive: true }); writeFileSync(join(d, path), text); }
  return d;
}
const code = (command: string, cwd: string) => promisify(exec)(command, { cwd, shell: platform.shell.bash(), env: { ...platform.shell.env(process.env), HOME: root, PYTHONDONTWRITEBYTECODE: '1' } }).then(() => 0, (e: { code: number }) => e.code);

const unit = (ok: boolean, head: string, base: string) => `${head}\n\nclass T(${base}):\n    def test_it(self):\n        self.assertTrue(${ok ? 'True' : 'False'})\n`;
const STYLES = { import: ['import unittest', 'unittest.TestCase'], from: ['from unittest import TestCase', 'TestCase'] } as const;

it('任意布局的 unittest 仓库，推出的命令跑得到测试，挂一条就非零；纯 pytest 当没有命令', async () => {
  const layouts = [...product(['tests', 'test', ''], [false, true], ['import', 'from'] as const)].filter(([dir, pkg]) => dir || !pkg);
  const seen = { ran: 0, none: 0 };
  await Promise.all(layouts.map(async ([dir, pkg, style]) => {
    const [head, base] = STYLES[style];
    // 根目录两种命名都查；子目录里 discover 默认只认 test*.py。
    for (const [good, bad] of dir ? [['test_a.py', 'test_b.py']] : [['test_a.py', 'test_b.py'], ['a_test.py', 'b_test.py']]) {
      const at = (f: string) => join(dir, f);
      const d = repo({ ...(pkg && { [at('__init__.py')]: '' }), [at(good as string)]: unit(true, head, base) });
      const command = repoTestCommand(testWorkers({}), d) as string;
      const where = `${dir || '根目录'} 包=${pkg} ${style} ${good}: ${command}`;
      expect(command, where).toBeDefined();
      expect(await code(command, d), where).toBe(0);
      writeFileSync(join(d, at(bad as string)), unit(false, head, base));
      expect(await code(command, d), where).toBe(1);
      seen.ran++;
    }
  }));
  seen.none = everyOne(product(['tests', 'test', ''], [false, true]), ([dir, pkg]) => {
    const d = repo({ ...(pkg && dir && { [join(dir, '__init__.py')]: '' }), [join(dir, 'test_a.py')]: 'def test_it():\n    assert True\n' });
    expect(repoTestCommand(testWorkers({}), d)).toBeUndefined();
  });
  expect(seen).toEqual({ ran: 12, none: 6 });
});

const PLACEHOLDER = 'echo "Error: no test specified" && exit 1';
const SCRIPTS = ['node --test', 'vitest run', 'jest', 'pnpm -r test', 'true'];

it('没配没豁免的仓库只要有真的 test 脚本就有核实命令，占位和读不懂的不算', async () => {
  const seen = { real: 0, none: 0, configured: 0 };
  await forAll((d) => {
    const script = d.pick<unknown>([...SCRIPTS, ...SCRIPTS, PLACEHOLDER, `  ${PLACEHOLDER}\n`, '', '   ', 3, null, undefined]);
    const shape = d.pick(['scripts', 'scripts', 'scripts', 'no-scripts', 'broken', 'missing', 'null'] as const);
    return { script, shape, python: d.bool(), configured: d.int(0, 6) === 0 };
  }, ({ script, shape, python, configured }) => {
    const pkg = { scripts: JSON.stringify({ name: 'x', scripts: { test: script, build: 'tsc' } }), 'no-scripts': '{"name":"x"}', broken: '{"scripts":', null: 'null', missing: undefined }[shape];
    const d = repo({ ...(pkg !== undefined && { 'package.json': pkg }), ...(python && { 'test_a.py': unit(true, ...STYLES.import) }) });
    const workers = testWorkers({}, configured ? { repo_test_commands: { [d]: 'make check' } } : {});
    const real = shape === 'scripts' && SCRIPTS.includes(script as string);
    const want = configured ? 'make check' : real ? 'npm test' : python ? `${platform.shell.python} -m unittest discover -p "test_*.py"` : undefined;
    expect(repoTestCommand(workers, d)).toBe(want);
    if (configured) seen.configured++; else if (real) seen.real++; else seen.none++;
  });
  expect(Math.min(seen.real, seen.none, seen.configured)).toBeGreaterThan(20);
});

// 子目录不是包时 discover 走不进去：不单独点它，一条测试都不跑、退出码 5。
it('测试只放在不是包的子目录 tests/unit/test_a.py 时，推出的命令也跑得到测试', async () => {
  const d = repo({ 'tests/unit/test_a.py': unit(true, ...STYLES.import) });
  expect(await code(repoTestCommand(testWorkers({}), d) as string, d)).toBe(0);
  // 好几个这样的目录，哪个里面挂了都得看得见。
  const many = repo({ 'tests/test_top.py': unit(true, ...STYLES.import), 'tests/unit/test_a.py': unit(true, ...STYLES.import), 'tests/pkg/__init__.py': '', 'tests/pkg/test_b.py': unit(true, ...STYLES.import), 'tests/web ui/test_c.py': unit(true, ...STYLES.import) });
  const command = repoTestCommand(testWorkers({}), many) as string;
  const py = platform.shell.python;
  expect(command).toBe(`${py} -m unittest discover -s tests && ${py} -m unittest discover -s tests/unit && ${py} -m unittest discover -s 'tests/web ui'`);
  expect(await code(command, many)).toBe(0);
  for (const at of ['tests/pkg/test_b.py', 'tests/web ui/test_c.py']) {
    writeFileSync(join(many, at), unit(false, ...STYLES.import));
    expect(await code(command, many), at).toBe(1);
    writeFileSync(join(many, at), unit(true, ...STYLES.import));
  }
});
