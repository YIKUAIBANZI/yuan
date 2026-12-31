import { afterEach, expect, it } from 'vitest';
import { browserRig, rules } from '../browser-rig.ts';
import { product } from './kit.ts';
import { APP, computerRig } from './mcp-computer-rig.ts';
import { platform } from '../../src/platform/index.ts';

afterEach(() => { delete process.env.FAKE_PROBE; });

it('浏览器：审批以后页面、参数、设置变了或叫停了，这一下不投递；什么都没变才投递', async () => {
  const b = await browserRig(rules([]));
  const ACTIONS = [
    ['browser_click', { target: 'e4' }, { target: 'e5' }],
    ['browser_type', { target: 'e3', text: '好', submit: true }, { target: 'e3', text: '坏', submit: true }],
    ['browser_press_key', { key: 'Enter', effect: 'send' }, { key: 'Space', effect: 'send' }],
  ] as const;
  const CHANGES = ['不变', '换页', '又动过一次', '改参数', '改设置', '丢掉绑定', '叫停'] as const;
  let checked = 0;
  for (const [[tool, args, other], change] of product(ACTIONS, CHANGES)) {
    b.hub.setMode('browser', [tool], 'direct');
    await b.hub.call('browser', 'browser_navigate', { url: 'https://ok.com/' });
    const approved: Record<string, unknown> = { ...args };
    expect(b.hub.gate('browser', tool, approved)?.floor).toBe('external_send');
    const signal = { aborted: false };
    if (change === '换页') await b.hub.call('browser', 'browser_navigate', { url: 'https://other.com/' });
    if (change === '又动过一次') await b.hub.call('browser', 'browser_navigate', { url: 'https://ok.com/' });
    if (change === '改参数') Object.assign(approved, other);
    if (change === '改设置') b.hub.setMode('browser', [tool], 'ask');
    if (change === '丢掉绑定') delete approved._yuanBinding;
    if (change === '叫停') signal.aborted = true;
    const before = b.calls().filter((c) => c.tool === tool).length;
    const r = await b.hub.call('browser', tool, approved, signal);
    const delivered = b.calls().filter((c) => c.tool === tool).length - before;
    expect([delivered, r.isError], `${tool} ${change} ${r.text}`).toEqual(change === '不变' ? [1, false] : [0, true]);
    checked++;
  }
  expect(checked).toBe(21);
  await b.hub.close();
});

it.skipIf(!platform.info.can.computer)('电脑操控：审批以后窗口、焦点、截图、参数变了或叫停了，这一下不投递', async () => {
  const c = await computerRig();
  const CHANGES = ['不变', '换窗口', '焦点换了', '重新截图', '改参数', '丢掉绑定', '叫停'] as const;
  let checked = 0, delivered = 0;
  for (const [tool, change] of product(['click', 'key', 'type_text'] as const, CHANGES)) {
    // 只有点击认截图号。
    if (change === '重新截图' && tool !== 'click') continue;
    delete process.env.FAKE_PROBE; c.setTree();
    const shot = await c.shot();
    const args: Record<string, unknown> = { app: APP, ...{ click: { x: 1, y: 2, element: '下一页', effect: 'send', shot }, key: { combo: 'return', effect: 'send' }, type_text: { text: '好' } }[tool] };
    expect(c.hub.gate('computer', tool, args)?.block).toBeUndefined();
    const signal = { aborted: false };
    if (change === '换窗口') c.setTree({ target: '999:2:3' });
    if (change === '焦点换了') process.env.FAKE_PROBE = 'AXButton 付款';
    if (change === '重新截图') await c.shot();
    if (change === '改参数') Object.assign(args, { click: { x: 9 }, key: { combo: 'tab' }, type_text: { text: '坏' } }[tool]);
    if (change === '丢掉绑定') delete args._yuanBinding;
    if (change === '叫停') signal.aborted = true;
    const before = c.inputs().length;
    const r = await c.hub.call('computer', tool, args, signal);
    const want = change === '不变';
    // 丢了绑定但带着目标的也算对不上。
    expect([c.inputs().length - before, r.isError], `${tool} ${change} ${r.text}`).toEqual(want ? [1, false] : [0, true]);
    checked++; if (want) delivered++;
  }
  expect([checked, delivered]).toEqual([19, 3]);
  await c.hub.close();
});

