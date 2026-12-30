// 设置大卡的各个分区：每个分区改过的东西，刷新后还在。
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { REPORT_MODES, REPORT_MODE_LABELS } from '../../../packages/shared/src/index.ts';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { closeSettings, dropHere, openSettings, sectionOf } from './shared.ts';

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

test('通用页「本机」组：开机时自动启动和两个防休眠，刷新后还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'general');
  const local = () => sectionOf(page, 'general').getByRole('region', { name: '本机', exact: true });
  const autostart = () => local().locator('#mac-autostart');
  const awake = () => local().locator('#mac-awake');
  const plugged = () => local().locator('#mac-awake-plugged');
  await autostart().click();
  await awake().click();
  await plugged().click();
  await expect(autostart()).toHaveAttribute('aria-checked', 'true');
  await expect(awake()).toHaveAttribute('aria-checked', 'true');
  await expect(plugged()).toHaveAttribute('aria-checked', 'true');
  expect(yuan.mac.state.autostart).toBe(true);
  expect(yuan.mac.state.plugged).toBe(true);
  await reopen(page, yuan, 'general');
  await expect(autostart()).toHaveAttribute('aria-checked', 'true');
  await expect(awake()).toHaveAttribute('aria-checked', 'true');
  await expect(plugged()).toHaveAttribute('aria-checked', 'true');
  await autostart().click();
  await expect(autostart()).toHaveAttribute('aria-checked', 'false');
  expect(yuan.mac.state.autostart).toBe(false);
});

test('自己加的连接器：停用的那台刷新后还停着，断开的那台刷新后不回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'connectors');
  const section = sectionOf(page, 'connectors');
  const row = (name: string) => section.locator(`li[data-server="${name}"]`);
  const pushed = page.locator('#settings .settings-pushed');
  await section.getByRole('button', { name: '自定义', exact: true }).click();
  const box = pushed.getByRole('textbox', { name: '链接、命令或配置' });
  await box.fill(JSON.stringify({ mcpServers: { notes: stdio(NOTES, { FAKE_NOTES_LOG: join(yuan.data, 'calls.log') }), echo: stdio(ECHO) } }));
  await box.press('Enter');
  await expect(row('notes')).toHaveAttribute('data-state', 'on', { timeout: 20000 });
  await expect(row('echo')).toHaveAttribute('data-state', 'on', { timeout: 20000 });

  await row('echo').locator('.entry-open').click();
  await pushed.getByRole('switch', { name: '启用 echo' }).click();
  await expect(pushed.getByRole('switch', { name: '启用 echo' })).toHaveAttribute('aria-checked', 'false');
  await reopen(page, yuan, 'connectors');
  await expect(row('echo')).toHaveAttribute('data-state', 'off');
  await expect(row('notes')).toHaveAttribute('data-state', 'on', { timeout: 20000 });

  await row('notes').locator('.entry-open').click();
  await dropHere(pushed);
  await expect(row('notes')).toHaveCount(0);
  await reopen(page, yuan, 'connectors');
  await expect(row('echo')).toHaveCount(1);
  await expect(row('notes')).toHaveCount(0);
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
    // 安全底线平时收成一行，点开看。
    const showFloor = () => access.getByRole('button', { name: /^安全底线/ }).click();
    await showFloor();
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
    await showFloor();
    await expect(access.locator('li.rule[data-floor]')).toHaveCount(3);
  });
});

test.describe('渠道', () => {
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
    await expect.poll(names).toEqual([before[1], before[0]]);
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
  test('任务汇报三档：点哪种存哪种，刷新后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    const group = () => sectionOf(page, 'general').getByRole('radiogroup', { name: '任务汇报' });
    const mode = (name: string) => group().getByRole('radio', { name, exact: true });
    const stored = () => page.evaluate(async () => ((await (await fetch('/api/settings/notify')).json()) as { report: { mode: string } }).report.mode);
    await expect(group().getByRole('radio')).toHaveText(REPORT_MODES.map(m => new RegExp(`${REPORT_MODE_LABELS[m]}$`)));
    for (const id of ['all_done', 'mute'] as const) {
      await mode(REPORT_MODE_LABELS[id]).click();
      await expect(mode(REPORT_MODE_LABELS[id])).toHaveAttribute('aria-checked', 'true');
      await expect.poll(stored).toBe(id);
      await reopen(page, yuan, 'general');
      await expect(mode(REPORT_MODE_LABELS[id])).toHaveAttribute('aria-checked', 'true');
    }
  });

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
    const night = () => sectionOf(page, 'general').getByRole('radiogroup', { name: '外观' }).getByRole('radio', { name: '夜间', exact: true });
    await night().click();
    await expect(night()).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await reopen(page, yuan, 'general');
    await expect(night()).toHaveAttribute('aria-checked', 'true');
  });

  test('颜色：黑白的底是纯白、夜里纯黑，刷新后还是黑白；选回淡紫就没了', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    const pick = (group: string, name: string) => sectionOf(page, 'general').getByRole('radiogroup', { name: group }).getByRole('radio', { name, exact: true });
    const html = page.locator('html');
    const body = page.locator('body');
    await pick('颜色', '黑白').click();
    await expect(html).toHaveAttribute('data-color', 'mono');
    await expect(body).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await pick('外观', '夜间').click();
    await expect(body).toHaveCSS('background-color', 'rgb(0, 0, 0)');
    await expect(pick('颜色', '黑白')).toHaveAttribute('aria-checked', 'true');
    await reopen(page, yuan, 'general');
    await expect(html).toHaveAttribute('data-color', 'mono');
    await expect(body).toHaveCSS('background-color', 'rgb(0, 0, 0)');
    await expect(pick('颜色', '黑白')).toHaveAttribute('aria-checked', 'true');
    await pick('颜色', '淡紫').click();
    await expect(html).not.toHaveAttribute('data-color');
    await expect(html).toHaveAttribute('data-theme', 'dark');
  });

  test('设备列表里有「这台」，且收不回自己', async ({ page, yuan }) => {
    await yuan.open(page);
    await openSettings(page, 'general');
    const me = sectionOf(page, 'general').locator('li.device', { hasText: '本机' });
    await expect(me).toHaveCount(1);
    await expect(me.getByRole('button', { name: /撤销/ })).toHaveCount(0);
  });
});

test('通用页「本机」「版本」「称呼」读不出来时写「读取失败」', async ({ page, yuan }) => {
  await page.route(/\/api\/settings\/(mac|update|owner)$/, route => route.fulfill({ status: 500, json: { error: '坏了' } }));
  await yuan.open(page);
  await openSettings(page, 'general');
  const general = sectionOf(page, 'general');
  await expect(general.getByRole('region', { name: '本机', exact: true }).locator('..').getByRole('alert')).toHaveText('读取失败');
  await expect(general.getByRole('region', { name: '版本', exact: true })).toContainText('读取失败');
  await expect(general.getByRole('textbox', { name: '你的称呼' })).toHaveAttribute('placeholder', '读取失败');
});
