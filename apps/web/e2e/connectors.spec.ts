// 设置 → 连接器：目录搜索、网页授权连上、移除、授权失效后重新连接、主人拒绝。授权服务器是进程内的假对端。
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import type { CatalogEntry } from '../../core/src/agent/mcp-catalog.ts';
import { CATALOG } from '../../core/src/agent/mcp-catalog.ts';
import { openConfig, openSettings, sectionOf, shotTo } from './shared.ts';

const SHOTS = join(homedir(), 'runs', 'yuan', '1205-connectors');
const section = (page: Page) => sectionOf(page, 'connectors');
const row = (page: Page, id: string) => section(page).locator(`li.cat[data-catalog="${id}"]`);
const card = (page: Page, id: string) => section(page).locator(`li.mcp[data-server="${id}"]`);
const entry = (id: string) => CATALOG.find(e => e.id === id) as CatalogEntry;
const rowId = (e: CatalogEntry) => ('client' in e ? e.client?.group?.id : undefined) ?? e.id;
const MEMBERS = CATALOG.filter(e => rowId(e) === 'google').map(e => e.id);
const ROWS = new Set(CATALOG.map(rowId)).size + 2; // 同组的目录项合成一行；最上面「搜索」一组是 Brave、Tavily
const GROUPS = ['搜索', ...new Set(CATALOG.map(e => e.category))];
const form = (page: Page, name: string) => section(page).getByRole('form', { name, exact: true });
const field = (page: Page, name: string, label: string) => form(page, name).getByLabel(`${name} ${label}`, { exact: true });
const tab = (page: Page, name: '可用' | '已连接') => section(page).getByRole('button', { name, exact: true });

async function openConnectors(page: Page, yuan: Yuan) {
  await yuan.open(page);
  await openSettings(page, 'connectors');
  await expect(row(page, 'notion')).toBeVisible();
}

/** 点「连接」，等授权页弹出来；在 hold 档下页上有一个「授权」。 */
async function connect(page: Page, name: string) {
  const popup = page.waitForEvent('popup');
  await row(page, name.toLowerCase()).getByRole('button', { name: `连接 ${name}`, exact: true }).click();
  return await popup;
}

test('「可用」页：按目录分组、全部列出，搜索只剩匹配的，找不到有话说，Esc 清掉', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await expect(section(page).locator('.set-group')).toHaveCount(GROUPS.length + 1); // 各分类加底部的添加
  await expect(section(page).locator('.set-group').first()).toContainText('Brave');
  await expect(section(page).locator('li.cat')).toHaveCount(ROWS);
  await shotTo(SHOTS, page, '01-可用');

  const search = section(page).getByLabel('搜索连接器');
  await search.fill('not');
  await expect(section(page).locator('li.cat')).toHaveCount(1);
  await expect(row(page, 'notion')).toBeVisible();
  await shotTo(SHOTS, page, '02-搜索');

  await search.fill('不存在的词zzz');
  await expect(section(page).locator('p.mcp-none')).toHaveText('没有找到');
  await expect(section(page).locator('li.cat')).toHaveCount(0);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(section(page).locator('li.cat')).toHaveCount(ROWS);
});

test('连接 Notion：弹出授权页，行写「待授权」，同意后行变「已连接」，已连接页有一张开着的卡', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  const popup = await connect(page, 'Notion');
  await expect(popup.getByRole('link', { name: '授权' })).toBeVisible();
  await expect(row(page, 'notion')).toHaveAttribute('data-state', 'pending');
  await expect(row(page, 'notion').locator('button.cat-btn')).toContainText('待授权');
  await shotTo(SHOTS, page, '03-待授权');

  // 回调页写完「Notion 已连接」就自己关掉。
  const closed = popup.waitForEvent('close');
  await popup.getByRole('link', { name: '授权' }).click();
  await closed;
  // 不刷新：core 推 settings.changed，这一行自己变。
  await expect(row(page, 'notion')).toHaveAttribute('data-state', 'connected');
  await expect(row(page, 'notion').locator('.cat-on')).toContainText('已连接');
  await shotTo(SHOTS, page, '04-连上了');
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(true);

  await tab(page, '已连接').click();
  await expect(card(page, 'notion')).toHaveAttribute('data-state', 'on');
  await card(page, 'notion').locator('button.mcp-main').click();
  await expect(card(page, 'notion').locator('li.chip')).toHaveCount(2);
  await shotTo(SHOTS, page, '05-已连接');
});

test('专岗资料页交接一个连接器：开了那行写「仅由此 bot 使用」，关了就没有', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connect(page, 'Notion');
  await expect(row(page, 'notion')).toHaveAttribute('data-state', 'connected');
  await page.evaluate(() => fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '记账' }) }));
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings')).toBeHidden();
  await page.locator('nav.side ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: '记账' }).click();
  await page.locator('button.who-main[aria-controls="workspace"]').click();
  await openConfig(page);
  await page.locator('[data-page="bot-mcp"]').click();
  const line = page.locator('li[data-mcp="notion"]');
  await expect(line).toHaveText('Notion');
  await line.getByRole('switch', { name: 'Notion' }).click();
  await expect(line.locator('.skill-line')).toHaveText('仅由此 bot 使用');
  await shotTo(SHOTS, page, '06-交给专岗');
  await line.getByRole('switch', { name: 'Notion' }).click();
  await expect(line.locator('.skill-line')).toHaveCount(0);
});

test('移除：卡没了，钥匙串里那条没了，「可用」里 Notion 又能连', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connect(page, 'Notion');
  await expect(row(page, 'notion')).toHaveAttribute('data-state', 'connected');
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(true);
  await tab(page, '已连接').click();
  await card(page, 'notion').locator('button.mcp-main').click();
  await card(page, 'notion').getByRole('button', { name: '移除', exact: true }).click();
  await card(page, 'notion').getByRole('group', { name: '确认移除' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(card(page, 'notion')).toHaveCount(0);
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(false);
  await tab(page, '可用').click();
  await expect(row(page, 'notion')).toHaveAttribute('data-state', 'available');
  await expect(row(page, 'notion').getByRole('button', { name: '连接 Notion', exact: true })).toBeVisible();
});

test('授权被收回：卡写「需要重新连接」，页签带点，点「重新连接」后回到在用', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connect(page, 'Linear');
  await expect(row(page, 'linear')).toHaveAttribute('data-state', 'connected');
  await tab(page, '已连接').click();
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'on');

  yuan.oauth.revoke();
  // 断开再连上，让元拿着失效的令牌去敲一次。
  await card(page, 'linear').getByRole('switch', { name: '断开 linear' }).click();
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'off');
  await card(page, 'linear').getByRole('switch', { name: '连接 linear' }).click();
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'auth');
  await expect(card(page, 'linear')).toContainText('需要重新连接');
  await tab(page, '可用').click();
  await expect(tab(page, '已连接')).toHaveAttribute('data-dot', '');
  await tab(page, '已连接').click();
  await shotTo(SHOTS, page, '06-需要重新连接');

  const popup = page.waitForEvent('popup');
  await card(page, 'linear').getByRole('button', { name: '重新连接 Linear', exact: true }).click();
  await popup;
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'on');
});

test('主人点了拒绝：行下面写「没有授权」，仍可再连', async ({ page, yuan }) => {
  yuan.oauth.mode = 'deny';
  await openConnectors(page, yuan);
  await connect(page, 'Linear');
  await expect(row(page, 'linear').locator('.set-why')).toContainText('没有授权');
  await expect(row(page, 'linear')).toHaveAttribute('data-state', 'available');
  await shotTo(SHOTS, page, '07-没连上');
});

const WRONG = 'not-the-key';

test('GitHub：展开填钥匙，Esc 只收表单，填错留在格里写原因，填对连上', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  const github = entry('github');
  const open = row(page, 'github').getByRole('button', { name: '连接 GitHub', exact: true });
  await open.click();
  const input = field(page, 'GitHub', '个人访问令牌');
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('type', 'password');
  await expect(form(page, 'GitHub').getByRole('link', { name: '获取', exact: true })).toHaveAttribute('href', 'keyUrl' in github ? github.keyUrl as string : '');
  await expect(row(page, 'github').getByRole('button', { name: '取消 GitHub', exact: true })).toHaveText('取消');
  await expect(form(page, 'GitHub').getByRole('button', { name: '连接', exact: true })).toBeDisabled();
  await shotTo(SHOTS, page, '01-GitHub展开');

  await input.press('Escape');
  await expect(form(page, 'GitHub')).toHaveCount(0);
  await expect(page.locator('#settings')).toBeVisible();
  await expect(open).toBeFocused();

  await open.click();
  await field(page, 'GitHub', '个人访问令牌').fill(WRONG);
  await field(page, 'GitHub', '个人访问令牌').press('Enter');
  await expect(row(page, 'github').locator('.set-why')).toContainText('钥匙不对');
  await expect(field(page, 'GitHub', '个人访问令牌')).toHaveValue(WRONG);
  await expect(row(page, 'github')).toHaveAttribute('data-state', 'available');
  expect(yuan.mcpSecrets.size).toBe(0);
  await shotTo(SHOTS, page, '02-GitHub填错');

  await field(page, 'GitHub', '个人访问令牌').fill(yuan.bearer.key);
  await field(page, 'GitHub', '个人访问令牌').press('Enter');
  await expect(row(page, 'github')).toHaveAttribute('data-state', 'connected');
  await expect(row(page, 'github').locator('.cat-on')).toContainText('已连接');
  await expect(form(page, 'GitHub')).toHaveCount(0);
  await shotTo(SHOTS, page, '03-GitHub连上');
  await tab(page, '已连接').click();
  await expect(card(page, 'github')).toHaveAttribute('data-state', 'on');
  await card(page, 'github').locator('button.mcp-main').click();
  await expect(card(page, 'github').locator('li.chip')).toHaveCount(1);
});

test('GitHub：把对的钥匙贴进空格子，不用按回车就连上', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await row(page, 'github').getByRole('button', { name: '连接 GitHub', exact: true }).click();
  await field(page, 'GitHub', '个人访问令牌').evaluate((el, text) => {
    const data = new DataTransfer(); data.setData('text', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, yuan.bearer.key);
  await expect(row(page, 'github')).toHaveAttribute('data-state', 'connected');
  await shotTo(SHOTS, page, '04-GitHub贴上就连');
});

test('12306：不用填，点一下就连上，没有表单', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await row(page, '12306').getByRole('button', { name: '连接 12306', exact: true }).click();
  await expect(form(page, '12306')).toHaveCount(0);
  await expect(row(page, '12306')).toHaveAttribute('data-state', 'connected');
  await shotTo(SHOTS, page, '05-12306一键');
});

test('Home Assistant：两格，第二格空着「连接」点不了', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await row(page, 'homeassistant').getByRole('button', { name: '连接 Home Assistant', exact: true }).click();
  const submit = form(page, 'Home Assistant').getByRole('button', { name: '连接', exact: true });
  await expect(form(page, 'Home Assistant').locator('input')).toHaveCount(2);
  await expect(field(page, 'Home Assistant', '地址')).toBeFocused();
  await field(page, 'Home Assistant', '地址').fill(yuan.bearer.base);
  await expect(submit).toBeDisabled();
  await field(page, 'Home Assistant', '长期访问令牌').fill(yuan.bearer.key);
  await expect(submit).toBeEnabled();
  await shotTo(SHOTS, page, '06-HomeAssistant两格');
  await submit.click();
  await expect(row(page, 'homeassistant')).toHaveAttribute('data-state', 'connected');
});

test('Google 几项合成一行：展开两格加回调地址，点回调地址复制，提交弹授权页，授权后整组一起连上', async ({ page, yuan, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  for (const id of MEMBERS) await expect(row(page, id)).toHaveCount(0);
  await expect(row(page, 'google')).toHaveCount(1);
  await expect(row(page, 'google')).toContainText('Gmail、日历、Drive、Docs');
  await row(page, 'google').getByRole('button', { name: '连接 Google', exact: true }).click();
  await expect(form(page, 'Google').locator('input')).toHaveCount(2);
  await expect(field(page, 'Google', '客户端 ID')).toBeFocused();
  await expect(field(page, 'Google', '客户端密钥')).toHaveAttribute('type', 'password');
  const chip = form(page, 'Google').getByRole('button', { name: '复制回调地址', exact: true });
  const callback = (await chip.innerText()).trim();
  expect(callback).toMatch(/^http:\/\/.+\/oauth\/callback$/);
  await shotTo(SHOTS, page, '07-Google展开');
  await chip.click();
  await expect(chip.locator('svg')).toBeVisible();
  await expect(chip).not.toContainText('http');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(callback);
  await shotTo(SHOTS, page, '08-Google已复制回调');

  await field(page, 'Google', '客户端 ID').fill(yuan.oauth.own.clientId);
  await field(page, 'Google', '客户端密钥').fill('any-secret');
  const popup = page.waitForEvent('popup');
  await form(page, 'Google').getByRole('button', { name: '连接', exact: true }).click();
  const authorize = await popup;
  await expect(authorize.getByRole('link', { name: '授权' })).toBeVisible();
  await expect(row(page, 'google')).toHaveAttribute('data-state', 'pending');
  await expect(row(page, 'google').locator('button.cat-btn')).toContainText('待授权');
  const asked = yuan.oauth.ownAuthorizes[yuan.oauth.ownAuthorizes.length - 1] as Record<string, string>;
  expect(asked.client_id).toBe(yuan.oauth.own.clientId);
  expect(asked.redirect_uri).toBe(callback);
  expect(asked.access_type).toBe('offline');
  expect(asked).not.toHaveProperty('resource');
  await shotTo(SHOTS, page, '09-Google待授权');
  const closed = authorize.waitForEvent('close');
  await authorize.getByRole('link', { name: '授权' }).click();
  await closed;
  await expect(row(page, 'google')).toHaveAttribute('data-state', 'connected');

  // 一次授权，每一项各自是一张开着的卡。
  await tab(page, '已连接').click();
  for (const id of MEMBERS) await expect(card(page, id)).toBeVisible();
  await shotTo(SHOTS, page, '10-Google整组已连接');
});

test('搜「出行」只剩「出行生活」一组', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await section(page).getByLabel('搜索连接器').fill('出行');
  await expect(section(page).locator('li.cat')).toHaveCount(new Set(CATALOG.filter(e => e.category === '出行生活').map(rowId)).size);
  await expect(section(page).locator('.set-group')).toHaveCount(1 + 1);
  await expect(section(page).locator('.set-group').first()).toContainText('出行生活');
  await shotTo(SHOTS, page, '11-搜出行');
});

test('长页与窄窗：七组全展开拍一张长图；窄窗里 Google 表单不超出卡片', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1280, height: 2600 });
  await openConnectors(page, yuan);
  await expect(section(page).locator('li.cat')).toHaveCount(ROWS);
  await shotTo(SHOTS, page, '12-可用长图');

  await page.setViewportSize({ width: 390, height: 844 });
  await row(page, 'google').scrollIntoViewIfNeeded();
  await row(page, 'google').getByRole('button', { name: '连接 Google', exact: true }).click();
  await expect(form(page, 'Google')).toBeVisible();
  await shotTo(SHOTS, page, '13-窄窗Google表单');
  const edge = async (loc: ReturnType<Page['locator']>) => (await loc.boundingBox()) as { x: number; y: number; width: number; height: number };
  const li = await edge(row(page, 'google'));
  const over: string[] = [];
  for (const el of await form(page, 'Google').locator('*').all()) {
    const box = await el.boundingBox();
    if (box && box.width > 0 && box.x + box.width > li.x + li.width + 0.5) over.push(await el.evaluate(n => n.tagName + '.' + n.className));
  }
  expect(over).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
