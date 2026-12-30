import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { renderParts } from '../../src/channels/render.ts';
import { forAll } from './kit.ts';

const PIECES = ['a', '0', '1', ' ', '\n', '`', '```', '*', '**', '_', '__', '[', ']', '(', ')', '#', '- ', '---', '<', '&', '。'];
const FORMATS = ['html', 'plain', 'whatsapp'] as const;

test('不含占位字符的回复，三种格式都渲染得完且不漏占位符', async () => {
  let runs = 0;
  await forAll(d => ({ text: d.text(PIECES, 30), format: d.pick(FORMATS), max: d.int(40, 200) }), ({ text, format, max }) => {
    runs++;
    expect(renderParts(text, format, max).join('')).not.toContain('\uE000');
  }, { runs: 500 });
  expect(runs).toBe(500);
});

// 卡死是同步死循环，只能放到子进程里掐时间。
const cwd = fileURLToPath(new URL('../../', import.meta.url));
function renders(text: string, limit = 3000): 'done' | 'hung' {
  const script = "import { renderParts } from './src/channels/render.ts'; renderParts(JSON.parse(process.argv[1]), 'html', 4096); process.stdout.write('done');";
  const out = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, JSON.stringify(text)], { cwd, encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL' });
  if ((out.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return 'hung';
  if (out.stdout !== 'done') throw new Error(out.stderr);
  return 'done';
}

test.fails('回复里带私用区占位字符也渲染得完', () => {
  // 对照组多给时间：机器忙时光起进程就要一两秒，不能当成卡死。
  expect(renders('普通的 `代码` 和 **粗体**', 10_000)).toBe('done');
  expect({ bare: renders('a\uE000b'), inCode: renders('`\uE0000\uE000`') }).toEqual({ bare: 'done', inCode: 'done' });
}, 30_000);
