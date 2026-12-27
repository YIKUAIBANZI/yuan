import { afterEach, expect, it, vi } from 'vitest';
import { Hand } from '../src/chrome/hand.ts';

afterEach(() => { vi.useRealTimers(); });

type Command = [{ tabId: number }, string, Record<string, unknown> | undefined];
function setup(hold?: (method: string) => Promise<unknown> | undefined) {
  const sent: Command[] = [];
  let world = 10;
  const hand = new Hand({ call: async <T>(_: string, ...params: unknown[]) => {
    const command = params as Command;
    sent.push(command);
    await hold?.(command[1]);
    return (command[1] === 'Page.createIsolatedWorld' ? { executionContextId: ++world } : {}) as T;
  } });
  const said = () => sent.filter(([, method]) => method === 'Runtime.evaluate').map(([to, , p]) => [to.tabId, p?.expression, p?.contextId]);
  return { hand, sent, said };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

it('接手一页：画光标的脚本放进单独的世界，已经开着的页当场就有；先在页中间待着', async () => {
  vi.useFakeTimers();
  const { hand, sent, said } = setup();
  await hand.take(7, 'main');
  await settle();
  const script = sent.find(([, method]) => method === 'Page.addScriptToEvaluateOnNewDocument')?.[2];
  expect(script).toMatchObject({ worldName: 'yuan', runImmediately: true, source: expect.stringContaining('attachShadow') });
  expect(said()).toEqual([[7, 'yuanCursor.stay()', 11]]);
  hand.leave(true);
});

it('点一下报位置，之后隔两秒报一声还在那儿；翻过页也按新页的编号说', async () => {
  vi.useFakeTimers();
  const { hand, said } = setup();
  await hand.take(7, 'main');
  await settle();
  hand.move(30, 40, true);
  await settle();
  await vi.advanceTimersByTimeAsync(4000);
  expect(said().slice(1)).toEqual([[7, 'yuanCursor.press(30,40)', 12], [7, 'yuanCursor.stay(30,40)', 13], [7, 'yuanCursor.stay(30,40)', 14]]);
  hand.leave(true);
});

it('放手：页还接着就叫它收拾，之后不再出声；页已经断了的什么都不说', async () => {
  vi.useFakeTimers();
  const { hand, said } = setup();
  await hand.take(7, 'main');
  await settle();
  hand.leave(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(said().at(-1)).toEqual([7, 'yuanCursor.off()', 11]);
  await hand.take(8, 'main');
  await settle();
  const before = said().length;
  hand.leave(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(said()).toHaveLength(before);
});

it('页上弹着对话框、说不进去：不攒着一声声重复说', async () => {
  vi.useFakeTimers();
  const { hand, sent } = setup((method) => (method === 'Runtime.evaluate' ? new Promise(() => undefined) : undefined));
  await hand.take(7, 'main');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent.filter(([, method]) => method === 'Runtime.evaluate')).toHaveLength(1);
  hand.leave(false);
});
