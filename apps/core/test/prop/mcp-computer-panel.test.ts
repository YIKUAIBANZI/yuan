import { expect, it } from 'vitest';
import { computerGuard } from '../../src/agent/mcp-computer.ts';
import { forAll, product } from './kit.ts';
import { computerRig } from './mcp-computer-rig.ts';
import { platform } from '../../src/platform/index.ts';

it.skipIf(!platform.info.can.computer)('探到系统选择框时，任意坐标、按键、打字、声明的后果都被挡下并指向交给主人', async () => {
  const { guard } = computerGuard({ name: () => '微信', closeMenu: () => undefined, probe: () => JSON.stringify({ panel: true }) }, { list: () => [], allow: () => {} });
  let n = 0;
  await forAll((d) => ({ tool: d.pick(['click', 'key', 'type_text']), args: { app: 'a.b', x: d.int(0, 5000), y: d.int(0, 5000), combo: d.pick(['return', 'tab', 'cmd+v', 'space', 'escape', 'a']),
    text: d.text(['/', 'a', '\n'], 6), effect: d.pick(['none', 'send', 'spend', 'unsure', undefined]) } }), ({ tool, args }) => {
    const r = guard(tool, args, undefined, undefined);
    n++;
    expect(r?.block).toBeTruthy();
    // 只缺 effect 的那种是让它补参数，其余的直接指路。
    if (args.effect || tool === 'type_text') expect(r?.block).toContain('hand_over_files');
  }, { runs: 1000 });
  expect(n).toBe(1000);
});

it.skipIf(!platform.info.can.computer)('选择框开关着随便换，开着时每种输入动作都不落到界面上，回话让它交给主人', async () => {
  const c = await computerRig();
  const seen = new Map<string, number>();
  const tools = ['click', 'key', 'type_text', 'scroll', 'click_element', 'type_into'];
  // 开着的排在前面和后面各一次，选择框关掉以后要能接着干活。
  for (const [tool, open] of product(tools, [true, false])) {
    const x = 10, effect = open ? 'send' : 'none', submit = open;
    c.setPanel(false);
    const id = await c.shot();
    const ref = (await c.refs()).find((r) => r.endsWith(tool === 'type_into' ? '.2' : '.3')) as string;
    // 点击要的是最新一张截图。
    const shot = tool === 'click' ? await c.shot() : id;
    c.setPanel(open);
    const before = c.inputs().length;
    const args = { click: { x, y: 3, shot, effect, element: '下一页' }, key: { combo: 'return', effect }, type_text: { text: 'a' }, scroll: { direction: 'down' },
      click_element: { ref, effect }, type_into: { ref, text: 'a', submit, effect } }[tool] as object;
    const r = await c.call(tool, args);
    const after = c.inputs().slice(before);
    if (!open) { expect(after, `${tool} ${r.text}`).toHaveLength(1); continue; }
    seen.set(tool, (seen.get(tool) ?? 0) + 1);
    // 按坐标、按键、打字在闸门就挡下；按元素的由助手认出来，回的是要主人接手。
    if (['click', 'key', 'type_text'].includes(tool)) { expect(after, tool).toEqual([]); expect(r.text).toContain('hand_over_files'); }
    else expect(JSON.parse(r.text), tool).toMatchObject({ status: 'needs_owner', reason: 'file_panel' });
  }
  expect([...seen.values()]).toEqual(tools.map(() => 1));
  await c.hub.close();
});
