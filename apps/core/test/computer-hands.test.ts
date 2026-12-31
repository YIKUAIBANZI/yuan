// 电脑操控的几样手上功夫：看图点、点完说清变没变、右键和菜单、拖。
import { beforeEach, expect, it } from 'vitest';
import type { McpHub } from '../src/agent/mcp.ts';
import { change, type SettingsDeps } from '../src/settings/http.ts';
import { act, agentCall, chat, el, gate, live, MEMO, NOTES, refOf, rig, shotId, wechat, win, type Node } from './computer-rig.ts';
import { platform } from '../src/platform/index.ts';

// 电脑操控只有 Mac 上有。
beforeEach(({ skip }) => skip(!platform.info.can.computer, '这台电脑上没有电脑操控'));

const SAFARI = 'com.apple.Safari';
const head = (text: string) => JSON.parse(text.split('\n')[0] as string) as { status?: string; changed?: boolean; note?: string; diff?: string[]; area?: string; menu?: { title: string }[] };
const tree = async (hub: McpHub, app = wechat) => (await hub.call('computer', 'ui_tree', { app })).text;
const shoot = async (hub: McpHub, app = wechat) => shotId((await hub.call('computer', 'screenshot', { app })).text);
const click = (hub: McpHub, shot: string, more: object = {}) => act(hub, 'click', { app: wechat, shot, x: 100, y: 60, element: '下一页', effect: 'none', ...more });
const dragArgs = (from: object, to: object, more: object = {}) => ({ app: wechat, from, to, element: '把这一条拖到那一条上面', effect: 'none', ...more });
/** 看一遍当前界面，回一份同一扇窗里从「消息」拖到「帮助」的参数。 */
async function refDrag(hub: McpHub, more: object = {}) {
  const t = await tree(hub);
  return dragArgs({ ref: refOf(t, '"消息"') }, { ref: refOf(t, '"帮助"') }, more);
}
/** 备忘录里的「消息」拖到微信里的「帮助」，两边都看过。 */
async function crossDrag(hub: McpHub, more: object = {}) {
  const from = refOf(await tree(hub, NOTES), '"消息"'), to = refOf(await tree(hub), '"帮助"');
  return dragArgs({ ref: from }, { ref: to }, { app: NOTES, to_app: wechat, ...more });
}

it('图片比窗口大时点图上的坐标：助手收到的是换算后的窗口点', async () => {
  const { hub, calls } = await rig({ env: { FAKE_SCALE: '2' } });
  expect((await click(hub, await shoot(hub))).isError).toBe(false);
  expect(calls('click')[0]?.slice(0, 3)).toEqual([wechat, '50', '30']);
});

it('图片比窗口大时闸门问的那个点也是换算过的', async () => {
  const { hub, calls } = await rig({ env: { FAKE_SCALE: '2' } });
  const shot = await shoot(hub);
  gate(hub, 'click', { app: wechat, shot, x: 100, y: 60, element: '下一页', effect: 'none' });
  expect(calls('probe').at(-1)).toEqual([wechat, '7', '50', '30']);
});

it('截图返回带图上认出来的字和它们的坐标', async () => {
  const { hub, fake } = await rig();
  fake('WORDS', JSON.stringify([{ text: '下一步', x: 120, y: 48 }, { text: '取消', x: 30, y: 48 }]));
  const r = await hub.call('computer', 'screenshot', { app: wechat });
  expect(r.text).toContain('「下一步」 120,48');
  expect(r.text).toContain('「取消」 30,48');
  expect(r.images).toHaveLength(1);
});

it('图上的字认失败时说明原因，图照给', async () => {
  const { hub } = await rig({ env: { FAKE_WORDS_ERROR: 'ocr-broke' } });
  const r = await hub.call('computer', 'screenshot', { app: wechat });
  expect(r.isError).toBe(false);
  expect(r.text).toContain('没认出图上的字：ocr-broke');
  expect(r.images).toHaveLength(1);
});

it('放大看一块不让原来的截图编号作废，之后还能照它点', async () => {
  const { hub, verbs } = await rig();
  const shot = await shoot(hub);
  const z = await act(hub, 'zoom', { app: wechat, shot, x: 0, y: 0, width: 100, height: 80 });
  expect(z.isError).toBe(false);
  expect(z.images).toHaveLength(1);
  expect((await click(hub, shot)).isError).toBe(false);
  // 最后那次截图是点完带回来的。
  expect(verbs()).toEqual(['shot', 'zoom', 'click', 'shot']);
});

const listAll = async (hub: McpHub) => {
  for (const tool of ['list_windows', 'list_apps', 'list_browsers']) expect((await act(hub, tool, tool === 'list_windows' ? { app: wechat } : {})).isError, tool).toBe(false);
};

it('查一下开着哪些窗口、应用和浏览器以后，原来的引用照样能点', async () => {
  const { hub } = await rig({ tree: chat() });
  const ref = refOf(await tree(hub), '"帮助"');
  await listAll(hub);
  const r = await act(hub, 'click_element', { app: wechat, ref, effect: 'none' });
  expect(r.isError, r.text).toBe(false);
});

it('查一下开着哪些窗口、应用和浏览器以后，原来的截图照样能点', async () => {
  const { hub } = await rig();
  const shot = await shoot(hub);
  await listAll(hub);
  const r = await click(hub, shot);
  expect(r.isError, r.text).toBe(false);
});

it('要点的那块画面变了：不点，回话里说清要重新截图', async () => {
  const { hub, fake, calls } = await rig();
  const shot = await shoot(hub);
  fake('PATCH', 'moved');
  const r = await click(hub, shot);
  expect(r.isError).toBe(true);
  expect(r.text).toContain('那个位置的画面变了，先重新 screenshot');
  // 助手拿到了点之前那张图去比。
  expect(calls('click')[0]?.[3]).toMatch(/before-.+\.png$/);
});

it('点完界面变了：带上多了什么、少了什么', async () => {
  const { hub, setTree } = await rig({ tree: chat() });
  const t = await tree(hub);
  setTree([...chat().slice(0, 3), el(2, 'link', '设置')]);
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t, '"发送"') });
  expect(head(r.text)).toMatchObject({ changed: true, diff: ['+ link "设置"', '- link "帮助"'] });
});

it('点完界面没变：再看一次还是一样，就说没有变化', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const t = await tree(hub);
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t, '"帮助"') });
  expect(head(r.text)).toMatchObject({ changed: false, note: expect.stringContaining('界面没有变化') });
  expect(calls('tree')).toHaveLength(3);
});

it('慢的应用第二次看才变：算变了', async () => {
  const { hub, fake } = await rig({ tree: chat() });
  const t = await tree(hub);
  fake('SLOW', JSON.stringify({ after: 2, nodes: [...chat(), el(3, 'button', '撤销')] }));
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t, '"帮助"') });
  expect(head(r.text)).toMatchObject({ changed: true, diff: ['+ button "撤销"'] });
  expect(r.text).toContain('button "撤销" [ref=');
});

it('看图点完：画面变了说变了多大一块，没变说没有变化', async () => {
  const { hub, fake } = await rig();
  const changed = await click(hub, await shoot(hub));
  expect(head(changed.text)).toMatchObject({ changed: true, area: '约 20%' });
  fake('CHANGED', '0');
  const same = await click(hub, shotId(changed.text));
  expect(head(same.text)).toMatchObject({ changed: false, note: expect.stringContaining('界面没有变化') });
});

// 十二行：引用尾号 .1（窗口）和 .12（付款）只差一位。
const TWELVE: Node[] = [win(), ...Array.from({ length: 11 }, (_, i) => el(i, 'button', i === 0 ? '帮助' : i === 10 ? '付款' : `第${i}个`))];

it('引用 .1 和 .12 不会互相认错：闸门和动手认的都是那一行', async () => {
  const { hub, calls } = await rig({ tree: TWELVE });
  const t = await tree(hub);
  const help = refOf(t, '"帮助"'), pay = refOf(t, '"付款"');
  expect([help.split('.')[1], pay.split('.')[1]]).toEqual(['2', '12']);
  const one = help.replace(/\.2$/, '.1');
  expect(gate(hub, 'click_element', { app: wechat, ref: one, effect: 'none' })).toBeNull();
  expect(gate(hub, 'click_element', { app: wechat, ref: pay, effect: 'none' })).toMatchObject({ floor: 'spend' });
  expect(gate(hub, 'drag', dragArgs({ ref: one }, { ref: help }))).toBeNull();
  expect(gate(hub, 'drag', dragArgs({ ref: one }, { ref: pay }))).toMatchObject({ floor: 'spend' });
  await act(hub, 'click_element', { app: wechat, ref: pay, effect: 'none' });
  expect(calls('press')[0]?.slice(1, 4)).toEqual(['w0.10', 'button', '付款']);
});

it('重新看过界面以后，旧引用点不了也拖不了', async () => {
  const { hub, verbs } = await rig({ tree: chat() });
  const args = await refDrag(hub);
  await tree(hub);
  expect(gate(hub, 'drag', { ...args })).toMatchObject({ block: expect.stringContaining('过期') });
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: (args.from as { ref: string }).ref });
  expect(r.isError).toBe(true);
  expect(r.text).toContain('过期');
  expect(verbs().filter((v) => v !== 'tree')).toEqual([]);
});

const rightClick = async (hub: McpHub) => act(hub, 'click_element', { app: wechat, ref: refOf(await tree(hub), '"帮助"'), button: 'right', effect: 'none' });
const menuVerbs = (verbs: string[]) => verbs.filter((v) => v !== 'tree' && v !== 'shot');

it('右键点出菜单：返回里带菜单项，pick_menu 选的是右键菜单', async () => {
  const { hub, verbs, calls } = await rig({ tree: chat() });
  const opened = await rightClick(hub);
  expect(head(opened.text).menu?.map((i) => i.title)).toEqual(['打开', '发送给朋友', '灰的', '更多']);
  const picked = await act(hub, 'pick_menu', { app: wechat, path: ['打开'], effect: 'none' });
  expect(picked.isError, picked.text).toBe(false);
  expect(menuVerbs(verbs())).toEqual(['press', 'context-pick']);
  expect(calls('context-pick')[0]?.[1]).toBe('["打开"]');
});

it('没开右键菜单时 pick_menu 选的是菜单栏', async () => {
  const { hub, verbs, calls } = await rig();
  const r = await act(hub, 'pick_menu', { app: wechat, path: ['文件', '新建'], effect: 'none' });
  expect(r.isError, r.text).toBe(false);
  expect(menuVerbs(verbs())).toEqual(['menu-pick']);
  expect(calls('menu-pick')[0]?.[1]).toBe('["文件","新建"]');
});

it('右键菜单开着时做别的动作：先把菜单关掉，之后 pick_menu 回到菜单栏', async () => {
  const { hub, verbs } = await rig({ tree: chat() });
  const opened = await rightClick(hub);
  await act(hub, 'click_element', { app: wechat, ref: refOf(opened.text, '"帮助"'), effect: 'none' });
  await act(hub, 'pick_menu', { app: wechat, path: ['文件', '新建'], effect: 'none' });
  expect(menuVerbs(verbs())).toEqual(['press', 'context-close', 'press', 'menu-pick']);
});

it('pick_menu 选「发送」「提交」这类要问主人，普通命令不问', async () => {
  const { hub } = await rig();
  const pick = (title: string) => gate(hub, 'pick_menu', { app: wechat, path: ['文件', title], effect: 'none' });
  for (const title of ['发送…', '提交']) expect(pick(title), title).toMatchObject({ floor: 'external_send' });
  expect(pick('新建')).toBeNull();
});

it('pick_menu 没写 effect 退回去补，不问主人', async () => {
  const { hub } = await rig();
  expect(gate(hub, 'pick_menu', { app: wechat, path: ['文件', '新建'] })).toEqual({ block: '没写 effect，补上再调' });
});

it('read_menu 不问主人，手上的引用照样能用', async () => {
  const { hub } = await rig({ tree: chat() });
  const ref = refOf(await tree(hub), '"帮助"');
  expect(gate(hub, 'read_menu', { app: wechat, path: ['文件'] })).toBeNull();
  const menu = await act(hub, 'read_menu', { app: wechat, path: ['文件'] });
  expect(menu.text).toContain('"title":"存储为…"');
  expect((await act(hub, 'click_element', { app: wechat, ref, effect: 'none' })).isError).toBe(false);
});

it('同一个应用里用 ref 拖：助手收到起点和终点那两个元素', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const r = await act(hub, 'drag', await refDrag(hub));
  expect(r.isError, r.text).toBe(false);
  const [app, spec] = calls('drag')[0] as string[];
  expect(app).toBe(wechat);
  expect(JSON.parse(spec as string)).toMatchObject({ from: { bundle: wechat, path: 'w0.0', name: '消息' }, to: { bundle: wechat, path: 'w0.2', name: '帮助' } });
});

it('跨应用拖：两边都看过才拖得了', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const r = await act(hub, 'drag', await crossDrag(hub));
  expect(r.isError, r.text).toBe(false);
  expect(JSON.parse(calls('drag')[0]?.[1] as string)).toMatchObject({ from: { bundle: NOTES }, to: { bundle: wechat } });
});

it('跨应用拖：终点那边没看过就被拒，不拖', async () => {
  const { hub, verbs } = await rig({ tree: chat() });
  const ref = refOf(await tree(hub, NOTES), '"消息"');
  const g = (to: object) => gate(hub, 'drag', dragArgs({ ref }, to, { app: NOTES, to_app: wechat }));
  expect(g({ ref })).toMatchObject({ block: expect.stringContaining('先 ui_tree') });
  expect(g({ shot: 'none', x: 1, y: 1 })).toMatchObject({ block: expect.stringContaining('先 screenshot') });
  expect(verbs()).not.toContain('drag');
});

it('同一个应用的两扇窗各看一张截图，两张都能拿来拖', async () => {
  const { hub, calls } = await rig();
  const at = async (window: number) => shotId((await hub.call('computer', 'screenshot', { app: wechat, window })).text);
  const from = await at(7), to = await at(8);
  const r = await act(hub, 'drag', dragArgs({ shot: from, x: 10, y: 10 }, { shot: to, x: 60, y: 40 }));
  expect(r.isError, r.text).toBe(false);
  expect(calls('drag')).toHaveLength(1);
});

it('拖完带回终点那边的界面，新引用当场能用', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const r = await act(hub, 'drag', await crossDrag(hub));
  expect(calls('tree').at(-1)?.[0]).toBe(wechat);
  expect((await act(hub, 'click_element', { app: wechat, ref: refOf(r.text, '"帮助"'), effect: 'none' })).isError).toBe(false);
});

it('拖的两端给坐标：各按自己那张截图的倍率换算', async () => {
  const { hub, calls } = await rig({ env: { FAKE_SCALE: JSON.stringify({ [NOTES]: 2, [wechat]: 4 }) } });
  const from = await shoot(hub, NOTES), to = await shoot(hub);
  const r = await act(hub, 'drag', dragArgs({ shot: from, x: 100, y: 60 }, { shot: to, x: 200, y: 80 }, { app: NOTES, to_app: wechat }));
  expect(r.isError, r.text).toBe(false);
  expect(JSON.parse(calls('drag')[0]?.[1] as string)).toMatchObject({ from: { x: 50, y: 30 }, to: { x: 50, y: 20 } });
  expect(calls('probe').slice(-2)).toEqual([[NOTES, '7', '50', '30'], [wechat, '7', '50', '20']]);
  expect(r.images).toHaveLength(1);
});

it('drag 没写 effect 退回去补', async () => {
  const { hub } = await rig({ tree: chat() });
  const { effect, ...args } = await refDrag(hub) as Record<string, unknown>;
  expect(effect).toBe('none');
  expect(gate(hub, 'drag', args)).toEqual({ block: '没写 effect，补上再调' });
});

it('往网页里拖：元说不会发出去也要问主人', async () => {
  const { hub, setPage } = await rig({ tree: chat() });
  const from = refOf(await tree(hub, NOTES), '"消息"');
  setPage('https://upload.example/');
  const to = refOf(await tree(hub, SAFARI), '"帮助"');
  expect(gate(hub, 'drag', dragArgs({ ref: from }, { ref: to }, { app: NOTES, to_app: SAFARI }))).toMatchObject({ floor: 'external_send' });
});

it('同一个网页里挪东西不问', async () => {
  const { hub, setPage } = await rig({ tree: chat() });
  setPage('https://board.example/');
  const t = await tree(hub, SAFARI);
  expect(gate(hub, 'drag', dragArgs({ ref: refOf(t, '"消息"') }, { ref: refOf(t, '"帮助"') }, { app: SAFARI }))).toBeNull();
});

it('拖到「先问我」里的应用要问，卡是「应用」', async () => {
  const { hub, ledger } = await rig({ tree: chat() });
  const to = refOf(await tree(hub, NOTES), '"帮助"'), from = refOf(await tree(hub), '"消息"');
  // 两边看过以后主人才把备忘录设成先问：看的时候放行过的应用不会再问。
  change({ ledger, live, emit: () => undefined } as unknown as SettingsDeps, 'computer.ask', [MEMO]);
  expect(gate(hub, 'drag', dragArgs({ ref: from }, { ref: to }, { to_app: NOTES }))).toMatchObject({ enter: expect.stringContaining('备忘录'), card: 'app' });
});

it('拖到主人不许去的网站：拦下不拖', async () => {
  const { hub, setPage } = await rig({ tree: chat(), sites: [{ site: 'bank.example', mode: 'block' }] });
  const from = refOf(await tree(hub, NOTES), '"消息"');
  setPage('https://bank.example/');
  // 内容没给元，它手上没有引用；随便给一个也过不去。
  await tree(hub, SAFARI);
  expect(gate(hub, 'drag', dragArgs({ ref: from }, { ref: 'x.1' }, { app: NOTES, to_app: SAFARI }))).toMatchObject({ block: '主人不许去 bank.example' });
});

it('拖完说不准收没收下：不重新看界面不许再拖，看过以后可以', async () => {
  const { hub, fake, calls } = await rig({ tree: chat() });
  fake('DRAG', 'unknown');
  const args = await refDrag(hub);
  expect(head((await act(hub, 'drag', { ...args })).text).status).toBe('unknown');
  const again = await act(hub, 'drag', { ...args });
  expect(again.isError).toBe(true);
  expect(again.text).toContain('先重新观察');
  expect(calls('drag')).toHaveLength(1);
  fake('DRAG', '');
  expect((await act(hub, 'drag', await refDrag(hub))).isError).toBe(false);
  expect(calls('drag')).toHaveLength(2);
});

it('drag 带 mouse 时原样传给助手', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  await act(hub, 'drag', await refDrag(hub, { mouse: true }));
  expect(JSON.parse(calls('drag')[0]?.[1] as string)).toMatchObject({ mouse: true });
});

it('拖完看不出变化：让去核实，不是换个办法再来', async () => {
  const { hub } = await rig({ tree: chat() });
  const r = await act(hub, 'drag', await refDrag(hub));
  expect(head(r.text)).toMatchObject({ changed: false, note: expect.stringContaining('别直接再拖') });
  expect(head(r.text).note).not.toContain('换个办法');
});

it('审批卡读得懂：右键、双击、按住 ⌘ 点、选菜单', async () => {
  const { hub, asks } = await rig({ tree: chat() });
  const ref = refOf(await tree(hub), '"帮助"');
  for (const more of [{ button: 'right' }, { count: 2 }, { hold: ['cmd'] }]) await agentCall(hub, 'click_element', { app: wechat, ref, effect: 'send', ...more });
  await agentCall(hub, 'pick_menu', { app: wechat, path: ['文件', '发送…'], effect: 'send' });
  expect(asks.map((a) => a.detail)).toEqual(['在微信里右键点「帮助」', '在微信里双击「帮助」', '在微信里按住 ⌘ 点「帮助」', '在微信里选菜单「文件 › 发送…」']);
});

it('审批卡读得懂跨应用拖：从哪个应用往哪个应用拖什么', async () => {
  const { hub, asks } = await rig({ tree: chat() });
  const args = await crossDrag(hub, { element: '把周报拖到聊天窗口', effect: 'send' });
  await agentCall(hub, 'drag', args);
  expect(asks.map((a) => a.detail)).toEqual(['从备忘录往微信，把周报拖到聊天窗口']);
});
