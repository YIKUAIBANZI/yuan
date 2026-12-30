// 定向测试命令怎么接文件。
import { expect, it } from 'vitest';
import { e2eCommand, scopedTestCommand } from '../../src/workers/completion.ts';
import { tokenizeBash } from '../../src/workers/permission-policy.ts';
import { everyOne, product } from './kit.ts';

const HEADS = ['npm', 'pnpm', 'yarn', 'npx', 'bun', 'vitest', './npm-like', 'pytest'] as const;
const SUBS = ['test', 't', 'run test', 'run-script unit', 'exec vitest run', 'vitest run', ''] as const;
const FLAGS = ['', '-s ', '--silent ', '--prefix=web ', '-C=web '] as const;
const FILES = [['a.test.ts'], ['dir/带 空格.test.ts', "it's.test.ts"]] as const;

it('定向命令只给 npm 脚本形式加分隔符，pnpm、yarn 和直接命令原样接文件', () => {
  let added = 0;
  const n = everyOne(product(HEADS, FLAGS, SUBS, FILES), ([head, flag, sub, files]) => {
    const command = `${head} ${flag}${sub}`.trim();
    const out = scopedTestCommand(command, [...files]);
    expect(out.startsWith(command)).toBe(true);
    const rest = out.slice(command.length);
    const needs = head === 'npm' && /^(test|t|run|run-script)( |$)/.test(sub);
    expect(rest.startsWith(' -- ')).toBe(needs);
    const args = needs ? rest.slice(4) : rest;
    expect(args.replace(/'\\''/g, '\x01').match(/'[^']*'/g)?.map((s) => s.slice(1, -1).replaceAll('\x01', "'"))).toEqual([...files]);
    if (needs) added++;
  });
  expect(n).toBe(HEADS.length * FLAGS.length * SUBS.length * FILES.length);
  expect(added).toBe(FLAGS.length * 4 * FILES.length);
});

it('e2e 定向命令只有 npm 带分隔符', () => {
  const commands = [...product(['npm', 'pnpm', 'yarn', 'npx'], SUBS)].map(([h, s]) => `${h} ${s}`.trim());
  const n = everyOne([...commands, undefined], (command) => {
    const tokens = tokenizeBash(e2eCommand(command, ['e2e/a.spec.ts']));
    expect(tokens.includes('--')).toBe(!/^(pnpm|yarn)\s/.test(command ?? ''));
    expect(tokens.at(-1)).toBe('e2e/a.spec.ts');
  });
  expect(n).toBe(29);
});
