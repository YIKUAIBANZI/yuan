import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { startProc } from '../src/agent/brain/proc.ts';

it('子进程的一行 JSON 里带 U+2028、U+2029 也是一条消息，不被当成换行切断', async () => {
  const messages: Record<string, unknown>[] = [];
  const script = 'process.stdout.write(JSON.stringify({ text: "上\\u2028下\\u2029完" }) + "\\n{\\"n\\":2}\\n")';
  const proc = startProc({ command: process.execPath, args: ['-e', script], cwd: tmpdir(), env: { PATH: process.env.PATH }, onMessage: (m) => { messages.push(m); } });
  await proc.exited;
  await expect.poll(() => messages).toEqual([{ text: '上 下 完' }, { n: 2 }]);
});
