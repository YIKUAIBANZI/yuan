// 设置大卡的八个分区：每个分区改过的东西，刷新后还在。
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { closeSettings, openSettings, sectionOf } from './shared.ts';

const must = <T>(v: T | null | undefined): T => { if (v == null) throw new Error('页面上没找到'); return v; };
const NOTES = fileURLToPath(new URL('../../core/test/fakes/fake-notes-mcp.ts', import.meta.url));
const ECHO = fileURLToPath(new URL('../../core/test/fakes/fake-mcp-server.ts', import.meta.url));

async function reopen(page: Page, yuan: Yuan, section: Parameters<typeof openSettings>[1]) {
  await page.reload();
  await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible();
  await openSettings(page, section);
  void yuan;
}
const stdio = (file: string, env?: Record<string, string>) => ({ type: 'stdio', command: process.execPath, args: [file], ...(env && { env }) });

test.describe('用量', () => {
  test('每天的上限：键盘调、拖着调，刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'usage');
    const toQuota = () => sectionOf(page, 'usage').getByRole('group', { name: '查看内容' }).getByRole('button', { name: '额度', exact: true }).click();
    await toQuota();
    const ruler = () => sectionOf(page, 'usage').locator('.ruler[data-ruler="每天"]');
    const limit = async () => ((await ruler().locator('.ruler-value').textContent()) ?? '').split('/').pop() ?? '';
    await expect.poll(limit).toBe('不限');
    const slider = ruler().getByRole('slider', { name: '每天的上限' });
    await slider.focus();
    // 每按一下等数字变了再按下一下：上一下还在路上就读数，读到的是中间值。
    let keyed = '不限';
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('ArrowLeft');
      await expect.poll(limit).not.toBe(keyed);
      keyed = await limit();
    }
    await reopen(page, yuan, 'usage');
    await toQuota();
    await expect.poll(limit).toBe(keyed);

    const box = must(await ruler().locator('.ruler-track').boundingBox());
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height / 2);
    await expect.poll(limit).not.toBe(keyed);
    const dragged = await limit();
    expect(dragged).not.toBe('不限');
    await reopen(page, yuan, 'usage');
    await toQuota();
    await expect.poll(limit).toBe(dragged);
    // 拖到最右头是「不设」。
    const again = must(await ruler().locator('.ruler-track').boundingBox());
    await page.mouse.click(again.x + again.width - 1, again.y + again.height / 2);
    await expect.poll(limit).toBe('不限');
  });
});

test('运行：开机时自动启动和不休眠，刷新后还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'runtime');
  await expect(sectionOf(page, 'runtime').locator('.health-row')).toContainText('运行中');
  const autostart = () => sectionOf(page, 'runtime').locator('#mac-autostart');
  const awake = () => sectionOf(page, 'runtime').locator('#mac-awake');
  const plugged = () => sectionOf(page, 'runtime').locator('#mac-awake-plugged');
  await autostart().click();
  await awake().click();
  await plugged().click();
  await expect(autostart()).toHaveAttribute('aria-checked', 'true');
  await expect(awake()).toHaveAttribute('aria-checked', 'true');
  await expect(plugged()).toHaveAttribute('aria-checked', 'true');
  expect(yuan.mac.state.autostart).toBe(true);
  expect(yuan.mac.state.plugged).toBe(true);
  await reopen(page, yuan, 'runtime');
  await expect(autostart()).toHaveAttribute('aria-checked', 'true');
  await expect(awake()).toHaveAttribute('aria-checked', 'true');
  await expect(plugged()).toHaveAttribute('aria-checked', 'true');
  await autostart().click();
  await expect(autostart()).toHaveAttribute('aria-checked', 'false');
  expect(yuan.mac.state.autostart).toBe(false);
});

test.describe('连接器', () => {
  const server = (page: Page, name: string) => sectionOf(page, 'connectors').locator(`li.mcp[data-server="${name}"]`);
  async function paste(page: Page, servers: Record<string, unknown>) {
    const box = sectionOf(page, 'connectors').getByLabel('添加连接器');
    await box.fill(JSON.stringify({ mcpServers: servers }));
    await box.press('Enter');
  }

  test('两个服务一开一关，开关刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'connectors');
    await paste(page, { notes: stdio(NOTES, { FAKE_NOTES_LOG: join(yuan.data, 'calls.log') }), echo: stdio(ECHO) });
    await expect(server(page, 'notes')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
    await expect(server(page, 'echo')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
    await server(page, 'echo').getByRole('switch', { name: '断开 echo' }).click();
    await expect(server(page, 'echo')).toHaveAttribute('data-state', 'off');
    await reopen(page, yuan, 'connectors');
    await expect(server(page, 'notes')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
    await expect(server(page, 'echo')).toHaveAttribute('data-state', 'off');
  });

  test('把一个工具改成「先问我」，刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'connectors');
    await paste(page, { notes: stdio(NOTES, { FAKE_NOTES_LOG: join(yuan.data, 'calls.log') }) });
    await expect(server(page, 'notes')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
    await server(page, 'notes').locator('button.mcp-main').click();
    const direct = server(page, 'notes').locator('section.chip-col[data-col=direct]');
    const ask = server(page, 'notes').locator('section.chip-col[data-col=ask]');
    await expect(ask.locator('li.chip[data-tool=send_message]')).toBeVisible();
    await expect(direct.locator('li.chip[data-tool=create_note]')).toBeVisible();
    await direct.locator('li.chip[data-tool=create_note]').click();
    await expect(ask.locator('li.chip[data-tool=create_note]')).toBeVisible();
    await reopen(page, yuan, 'connectors');
    await server(page, 'notes').locator('button.mcp-main').click();
    await expect(server(page, 'notes').locator('section.chip-col[data-col=ask] li.chip[data-tool=create_note]')).toBeVisible();
  });

  test('粘一段 JSON 加一个，再删掉', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'connectors');
    await paste(page, { echo: stdio(ECHO) });
    await expect(server(page, 'echo')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
    await server(page, 'echo').locator('button.mcp-main').click();
    await server(page, 'echo').getByRole('button', { name: '移除', exact: true }).click();
    await server(page, 'echo').getByRole('group', { name: '确认移除' }).getByRole('button', { name: '移除', exact: true }).click();
    await expect(server(page, 'echo')).toHaveCount(0);
    await reopen(page, yuan, 'connectors');
    await expect(server(page, 'echo')).toHaveCount(0);
  });
});

test('技能：点一条在用的，看到它的正文', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'skills');
  const item = sectionOf(page, 'skills').locator('li.skill-item[data-skill]').first();
  await expect(item).toBeVisible();
  await item.locator('button.skill-main').click();
  await expect(item.locator('.skill-body .skill-doc')).not.toBeEmpty();
});

test.describe('权限', () => {
  test('沙盒开关刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'access');
    const sandbox = () => sectionOf(page, 'access').locator('#access-sandbox');
    const was = await sandbox().getAttribute('aria-checked');
    await sandbox().click();
    const now = was === 'true' ? 'false' : 'true';
    await expect(sandbox()).toHaveAttribute('aria-checked', now);
    await reopen(page, yuan, 'access');
    await expect(sandbox()).toHaveAttribute('aria-checked', now);
  });

  test('加一条规则、删掉；三条地板在、删不掉', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'access');
    const access = sectionOf(page, 'access');
    await expect(access.locator('li.rule[data-floor]')).toHaveCount(3);
    await expect(access.locator('li.rule[data-floor]').getByRole('button')).toHaveCount(0);
    await expect(access.locator('li.rule[data-floor] input')).toHaveCount(0);
    await access.getByRole('button', { name: '添加规则', exact: true }).click();
    const add = access.getByRole('textbox', { name: '添加规则' });
    await add.fill('周末不要打扰我');
    await add.press('Enter');
    const rule = access.locator('li.rule[data-rule]');
    await expect(rule).toHaveCount(1);
    await expect(rule.getByRole('textbox', { name: '规则' })).toHaveValue('周末不要打扰我');
    await reopen(page, yuan, 'access');
    await expect(access.locator('li.rule[data-rule]')).toHaveCount(1);
    await access.locator('li.rule[data-rule]').getByRole('button', { name: '移除这条规则' }).click();
    await expect(access.locator('li.rule[data-rule]')).toHaveCount(0);
    await reopen(page, yuan, 'access');
    await expect(access.locator('li.rule[data-rule]')).toHaveCount(0);
    await expect(access.locator('li.rule[data-floor]')).toHaveCount(3);
  });
});

test.describe('渠道', () => {
  test('长任务汇报怎么汇报：改了刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'channels');
    const mode = (m: string) => sectionOf(page, 'channels').getByRole('radiogroup', { name: '汇报方式' }).locator(`button.report[data-mode=${m}]`);
    await mode('all_done').click();
    await expect(mode('all_done')).toHaveAttribute('aria-checked', 'true');
    await reopen(page, yuan, 'channels');
    await expect(mode('all_done')).toHaveAttribute('aria-checked', 'true');
  });

  test('消息发送顺序先走哪个：拖着排或 Alt+↑↓，刷新后次序不变', async ({ page, yuan }) => {
    for (const id of ['telegram', 'feishu'] as const) { yuan.channels[id].setState({ state: 'connected' }); yuan.channels[id].bindOwner('主人'); }
    await yuan.open(page);
    await openSettings(page, 'channels');
    const rows = () => sectionOf(page, 'channels').locator('ol.brain-order li.brain-row');
    const names = () => rows().evaluateAll(r => r.map(x => x.getAttribute('data-channel')));
    await expect(rows()).toHaveCount(2);
    const before = (await names()) as string[];
    await rows().nth(1).locator('.brain-main').focus();
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(names).toEqual([before[1], before[0]]);
    await reopen(page, yuan, 'channels');
    expect(await names()).toEqual([before[1], before[0]]);
    // 鼠标拖回去。
    const a = must(await rows().nth(0).boundingBox());
    const b = must(await rows().nth(1).boundingBox());
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2, (a.y + b.y) / 2, { steps: 6 });
    await page.mouse.move(a.x + a.width / 2, b.y + b.height - 2, { steps: 6 });
    await page.mouse.up();
    await expect.poll(names).toEqual(before);
  });
});

test.describe('通用', () => {
  test('改名字：在元的资料页头上改，聊天头跟着变，刷新后还在；设置里不再有名字框', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    await expect(page.locator('#settings-name')).toHaveCount(0);
    await closeSettings(page);
    await page.locator('button.who-main').click();
    const name = page.locator('#workspace div.profile-who').getByLabel('名字', { exact: true });
    await name.fill('小元');
    await name.press('Enter');
    await expect(page.locator('.chat-head .who-name').first()).toHaveText('小元');
    await page.reload();
    await expect(page.locator('.chat-head .who-name').first()).toHaveText('小元');
  });

  test('主题：切到夜间，刷新后还是夜间', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    const theme = () => sectionOf(page, 'general').getByRole('group', { name: '主题模式' });
    await theme().getByRole('button', { name: '夜间', exact: true }).click();
    await expect(theme().getByRole('button', { name: '夜间', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await reopen(page, yuan, 'general');
    await expect(theme().getByRole('button', { name: '夜间', exact: true })).toHaveAttribute('aria-pressed', 'true');
  });

  test('设备列表里有「这台」，且收不回自己', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    const me = sectionOf(page, 'general').locator('li.device', { hasText: '本机' });
    await expect(me).toHaveCount(1);
    await expect(me.getByRole('button', { name: /撤销/ })).toHaveCount(0);
  });
});
