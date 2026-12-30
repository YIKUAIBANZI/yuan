import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { runDirect } from '../../src/agent/hands/sandbox.ts';
import { everyOne, product } from './kit.ts';

type End = { command: string; code: number };
const ENDS: Record<string, End> = {
  正常退出: { command: 'true', code: 0 }, 退出码1: { command: 'exit 1', code: 1 }, 自己退137: { command: 'exit 137', code: 137 },
  自己杀自己: { command: 'kill -9 $$', code: 137 }, 被别的信号杀: { command: 'kill -TERM $$', code: 137 },
  自己的子进程被杀: { command: "bash -c 'kill -9 $$'", code: 137 }, timeout命令写法: { command: 'echo timeout:5; exit 124', code: 124 },
};
const run = (command: string, timeoutMs: number, signal?: AbortSignal) =>
  runDirect({ command, cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs, onData: () => {}, ...(signal && { signal }) })
    .then((r) => ({ exit: r.exitCode }), (e: Error) => ({ error: e.message }));

it('只有计时器到点的命令报超时，别的收场不管退出码是几都照实回', async () => {
  const cases = [...product(Object.keys(ENDS), ['马上', '忙一会儿'] as const)];
  const got = await Promise.all(cases.map(([name, pace]) => run(`${pace === '马上' ? '' : 'sleep 0.05; '}${ENDS[name]?.command}`, 8_000)));
  expect(everyOne(cases.map((c, i) => [c, got[i]] as const), ([[name], r]) => { expect(r, name).toEqual({ exit: ENDS[name]?.code }); })).toBe(14);

  // 被主人叫停的和超时的：同样是 SIGKILL 收场，只有后者算超时。
  for (const at of [0, 30, 150]) {
    const stop = new AbortController();
    if (!at) stop.abort(); else setTimeout(() => stop.abort(), at);
    expect(await run('sleep 20', 8_000, stop.signal), `${at}ms 叫停`).toEqual({ exit: 137 });
  }
  for (const [command, ms] of [['sleep 20', 40], ['sleep 20 | cat', 200], ["trap '' TERM; sleep 20", 120]] as const) {
    expect(await run(command, ms), command).toEqual({ error: `timeout:${ms / 1000}` });
  }
});
