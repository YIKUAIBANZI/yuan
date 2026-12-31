// 设置 → 连接器：找到一家、点一下连上、管它的工具、断开。授权服务器和要密钥的服务都是进程内的假对端。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { CATALOG, type CatalogEntry } from '../../core/src/agent/mcp-catalog.ts';
import { startFakeOauthMcp } from '../../core/test/fakes/fake-oauth-mcp.ts';
import { back, openConfig, openSettings, sectionOf, shotTo } from './shared.ts';

const SHOTS = join(homedir(), 'runs', 'yuan', '1228-settings');
const NOTES = fileURLToPath(new URL('../../core/test/fakes/fake-notes-mcp.ts', import.meta.url));

const section = (page: Page) => sectionOf(page, 'connectors');
const card = (page: Page, id: string) => section(page).locator(`li.conn-cell[data-catalog="${id}"]`);
const added = (page: Page) => section(page).getByRole('region', { name: '已添加', exact: true });
const row = (page: Page, id: string) => added(page).locator(`li[data-server="${id}"]`);
const pushed = (page: Page) => page.locator('#settings .settings-pushed');
const search = (page: Page) => section(page).getByRole('searchbox', { name: '搜索连接器' });
const connect = (page: Page, id: string, name: string) => card(page, id).getByRole('button', { name: `连接 ${name}`, exact: true });
const rowId = (e: CatalogEntry) => ('client' in e ? e.client?.group?.id : undefined) ?? e.id;
/** 这一类在目录里占几张卡；网页搜索那两家排在「搜索」里。 */
const cardsIn = (category: string) => new Set(CATALOG.filter(e => e.category === category).map(rowId)).size + (category === '搜索' ? 2 : 0);

async function openConnectors(page: Page, yuan: Yuan) {
  await yuan.open(page);
  await openSettings(page, 'connectors');
  await expect(card(page, 'notion')).toBeVisible();
}
/** 默认档的授权服务器一跳就同意：点卡、等卡变成已连接。 */
async function connectNow(page: Page, id: string, name: string) {
  await connect(page, id, name).click();
  await expect(card(page, id)).toHaveAttribute('data-state', 'connected');
}
/** 点一下会弹登录页的东西，回那一页。 */
async function popupFrom(page: Page, target: Locator) {
  const popup = page.waitForEvent('popup');
  await target.click();
  return await popup;
}
/** 不点什么就关掉弹出页：先等它离开 about:blank，跳到一半关，Chromium 收不掉。 */
async function closeLoaded(popup: Page) {
  await popup.waitForURL(url => url.href !== 'about:blank');
  await popup.close();
}
/** 在登录页上点「授权」或「拒绝」。连上了回调页自己关掉；没连上停着说原因，主人自己关。 */
async function answer(popup: Page, name: '授权' | '拒绝') {
  if (name === '拒绝') {
    await popup.getByRole('link', { name, exact: true }).click();
    await expect(popup.getByRole('heading')).toContainText('连接失败');
    await popup.close();
    return;
  }
  const closed = popup.waitForEvent('close');
  await popup.getByRole('link', { name, exact: true }).click();
  await closed;
}
const GOOGLE_IDS = ['gmail', 'google-calendar', 'google-drive', 'google-docs'];
const CLIENT = JSON.stringify({ installed: { client_id: 'byo-client', client_secret: 's' } });
const download = (yuan: Yuan, name: string) => writeFileSync(join(yuan.home, 'Downloads', name), CLIENT);
/** Google 那一页上点「打开 Google」；Google 自己的页面拦在本地，不出网。 */
async function openGoogle(page: Page, yuan: Yuan, context: BrowserContext) {
  await context.route('https://console.cloud.google.com/**', route => route.fulfill({ contentType: 'text/html', body: 'Google' }));
  await openConnectors(page, yuan);
  await expect(card(page, 'google')).toContainText('Gmail、日历、Drive、Docs');
  await connect(page, 'google', 'Google').click();
  await closeLoaded(await popupFrom(page, pushed(page).getByRole('link', { name: '打开 Google' })));
}
/** core 自己打开的登录页（假的系统浏览器只记地址）：在这里开出来点授权。 */
async function authorize(page: Page, url: string) {
  const tab = await page.context().newPage();
  await tab.goto(url);
  await tab.getByRole('link', { name: '授权', exact: true }).click();
  await expect(tab.getByRole('heading')).toContainText('已连接');
  await tab.close();
}
const top = async (target: Locator) => (await target.boundingBox())?.y ?? Number.NaN;

test('目录：默认有「常用」和各分类，点一个分类只剩这一类，搜索只剩匹配的，搜不到写「没有找到」，Esc 清掉', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  const categories = [...new Set(CATALOG.map(e => e.category))];
  await expect(section(page).locator('.set-group-title')).toHaveText(['常用', ...categories]);
  const chips = section(page).getByRole('group', { name: '分类' });
  await expect(chips.getByRole('button')).toHaveText(['全部', ...categories]);
  const all = await section(page).locator('li.conn-cell').count();
  await shotTo(SHOTS, page, '01-连接器目录');

  await chips.getByRole('button', { name: '支付', exact: true }).click();
  await expect(section(page).locator('li.conn-cell')).toHaveCount(cardsIn('支付'));
  await expect(card(page, 'stripe')).toBeVisible();
  await expect(card(page, 'notion')).toHaveCount(0);
  await chips.getByRole('button', { name: '全部', exact: true }).click();
  await expect(section(page).locator('li.conn-cell')).toHaveCount(all);

  await search(page).fill('notion');
  await expect(section(page).locator('li.conn-cell')).toHaveCount(1);
  await expect(card(page, 'notion')).toBeVisible();
  await search(page).fill('不存在的词zzz');
  await expect(section(page).getByRole('status')).toHaveText('没有找到');
  await expect(section(page).locator('li.conn-cell')).toHaveCount(0);
  await search(page).press('Escape');
  await expect(search(page)).toHaveValue('');
  await expect(section(page).locator('li.conn-cell')).toHaveCount(all);
  await expect(page.locator('#settings')).toBeVisible();
});

test('点 Notion 的卡就去登录，授权后不用刷新：卡打勾、「已添加」多一行，手底下的卡不挪位', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await card(page, 'notion').evaluate(el => el.scrollIntoView({ block: 'center' }));
  const before = await top(card(page, 'notion'));
  const popup = await popupFrom(page, connect(page, 'notion', 'Notion'));
  await expect(card(page, 'notion')).toHaveAttribute('data-state', 'pending');
  await expect(card(page, 'notion')).toContainText('等待登录');
  await shotTo(SHOTS, page, '02-等待登录');
  await answer(popup, '授权');

  await expect(card(page, 'notion')).toHaveAttribute('data-state', 'connected');
  await expect(card(page, 'notion').getByRole('button', { name: 'Notion，已连接', exact: true })).toBeVisible();
  await expect(row(page, 'notion')).toContainText('2 个工具');
  await expect.poll(async () => Math.abs(await top(card(page, 'notion')) - before)).toBeLessThanOrEqual(2);
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(true);
  await shotTo(SHOTS, page, '03-连上了');
});

test('登录页点了拒绝：卡上写「已取消授权」，再点一次能重新来，原因清掉', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await answer(await popupFrom(page, connect(page, 'linear', 'Linear')), '拒绝');
  await expect(card(page, 'linear')).toContainText('已取消授权');
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'available');
  await shotTo(SHOTS, page, '04-拒绝了');

  const popup = await popupFrom(page, connect(page, 'linear', 'Linear'));
  await expect(card(page, 'linear')).toContainText('等待登录');
  await expect(card(page, 'linear')).not.toContainText('已取消授权');
  await answer(popup, '授权');
  await expect(card(page, 'linear')).toHaveAttribute('data-state', 'connected');
  await expect(card(page, 'linear')).not.toContainText('已取消授权');
});

test('要填东西的一家：点卡进它的页，填错写原因并留在原页，填对就连上、看到工具', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connect(page, 'homeassistant', 'Home Assistant').click();
  const form = pushed(page).getByRole('form', { name: 'Home Assistant', exact: true });
  const address = form.getByLabel('Home Assistant 地址');
  const token = form.getByLabel('Home Assistant 长期访问令牌');
  const submit = form.getByRole('button', { name: '连接', exact: true });
  await expect(address).toBeFocused();
  await expect(token).toHaveAttribute('type', 'password');
  await address.fill(yuan.bearer.base);
  await expect(submit).toBeDisabled();
  await token.fill('not-the-key');
  await submit.click();
  await expect(pushed(page).getByRole('alert')).toHaveText('密钥无效，或没有权限');
  await expect(token).toHaveValue('not-the-key');
  await shotTo(SHOTS, page, '05-密钥填错');

  await token.fill(yuan.bearer.key);
  await submit.click();
  await expect(pushed(page).locator('[data-tool="whoami"]')).toBeVisible();
  await expect(form).toHaveCount(0);
  await back(page, '连接器').click();
  await expect(row(page, 'homeassistant')).toContainText('1 个工具');
});

test('本机 gh 登录过：点 GitHub 直接连上，不用填', async ({ page, yuan }) => {
  mkdirSync(join(yuan.home, '.config', 'gh'), { recursive: true });
  writeFileSync(join(yuan.home, '.config', 'gh', 'hosts.yml'), 'github.com:\n  user: fake\n');
  await openConnectors(page, yuan);
  await connectNow(page, 'github', 'GitHub');
  await expect(pushed(page)).toHaveCount(0);
  await expect(row(page, 'github')).toContainText('1 个工具');
});

test('本机没有 gh 登录：点 GitHub 进「手动填写」那页，令牌贴进空格子就连上', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connect(page, 'github', 'GitHub').click();
  const input = pushed(page).getByLabel('GitHub 访问令牌');
  await expect(input).toBeFocused();
  await expect(pushed(page).getByRole('link', { name: '创建访问令牌' })).toHaveAttribute('href', /^https:\/\/github\.com\/settings\//);
  await input.evaluate((el, text) => {
    const data = new DataTransfer(); data.setData('text', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, yuan.bearer.key);
  await expect(pushed(page).locator('[data-tool="whoami"]')).toBeVisible();
});

test('搜索框里贴一个链接：出一张「自定义连接器」卡，点了去登录，授权后连上', async ({ page, yuan }) => {
  // 目录里的地址都指着夹具那台假服务，贴链接要换一台，才是目录外的。
  const other = await startFakeOauthMcp();
  other.mode = 'hold';
  try {
    await openConnectors(page, yuan);
    await search(page).fill(other.url('acme'));
    const spec = card(page, '+spec');
    await expect(spec).toContainText('自定义连接器');
    await expect(section(page).locator('li.conn-cell')).toHaveCount(1);
    await shotTo(SHOTS, page, '06-贴链接');
    const popup = await popupFrom(page, spec.getByRole('button'));
    await expect(pushed(page)).toContainText('等待登录');
    await answer(popup, '授权');
    await expect(pushed(page).locator('[data-tool]')).toHaveCount(2);
    await back(page, '连接器').click();
    await expect(added(page).locator('li[data-server]')).toContainText('2 个工具');
  } finally {
    await other.close();
  }
});

test('贴链接加上以后退回列表：搜索框清空，看得到刚加的那台', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await search(page).fill(`${yuan.bearer.url}?again`);
  await card(page, '+spec').getByRole('button').click();
  const form = pushed(page).getByRole('form', { name: '自定义连接器' });
  await form.getByLabel('访问令牌').fill(yuan.bearer.key);
  await form.getByRole('button', { name: '连接', exact: true }).click();
  await expect(pushed(page).locator('[data-tool="whoami"]')).toBeVisible();
  await back(page, '连接器').click();
  await expect(search(page)).toHaveValue('', { timeout: 3000 });
  await expect(added(page).locator('li[data-server]')).toHaveCount(1);
});

test('贴进来的链接要访问令牌：带到自定义那一页要求填，填上就连', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await search(page).fill(yuan.bearer.url);
  await card(page, '+spec').getByRole('button').click();
  const form = pushed(page).getByRole('form', { name: '自定义连接器' });
  await expect(form.getByRole('textbox', { name: '链接、命令或配置' })).toHaveValue(yuan.bearer.url);
  const token = form.getByLabel('访问令牌');
  await expect(token).toBeFocused();
  await shotTo(SHOTS, page, '07-要访问令牌');
  await token.fill(yuan.bearer.key);
  await form.getByRole('button', { name: '连接', exact: true }).click();
  await expect(pushed(page).locator('[data-tool="whoami"]')).toBeVisible();
});

test('目录里没有的去登记处搜：出现「更多」，点了登录、连上', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  // 登记处的结果只收 https，进程内的假服务是 http：在浏览器这一头直接给结果。
  // host 和 core 一样从地址里取：卡靠它认「刚加上的就是这一条」。
  const url = yuan.oauth.url('acme'), { host } = new URL(url);
  await page.route('**/api/settings/mcp/search*', route => route.fulfill({ json: { results: [{ name: 'Acme 笔记', blurb: '笔记', host, url }] } }));
  await openConnectors(page, yuan);
  await search(page).fill('acme');
  const more = section(page).getByRole('region', { name: '更多', exact: true });
  const found = more.locator('li.conn-cell');
  await expect(found).toContainText('Acme 笔记');
  await expect(found).toContainText(host);
  await shotTo(SHOTS, page, '08-登记处更多');
  const popup = await popupFrom(page, found.getByRole('button', { name: '连接 Acme 笔记' }));
  await expect(found).toContainText('等待登录');
  await answer(popup, '授权');
  await expect(found).toHaveAttribute('data-state', 'connected');
  await expect(added(page).locator('li[data-server]')).toContainText('2 个工具');
});

test('一台的页：工具分「只读」「写入和删除」，单个和整组都能改档，刷新后还在；往外发的不能选「允许」', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await section(page).getByRole('button', { name: '自定义', exact: true }).click();
  const box = pushed(page).getByRole('textbox', { name: '链接、命令或配置' });
  await box.fill(JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: join(yuan.data, 'calls.log') } } } }));
  await box.press('Enter');

  const group = (id: 'read' | 'write') => pushed(page).locator(`[data-tools="${id}"]`);
  const tool = (name: string) => pushed(page).locator(`[data-tool="${name}"]`);
  const all = (id: 'read' | 'write', label: string) => group(id).getByRole('group', { name: id === 'read' ? '只读' : '写入和删除', exact: true }).getByRole('button', { name: label, exact: true });
  const one = (name: string, label: string) => tool(name).getByRole('button', { name: label, exact: true });
  await expect(group('read').locator('[data-tool="search_notes"]')).toBeVisible({ timeout: 20000 });
  await expect(group('write').locator('[data-tool]')).toHaveCount(2);
  await expect(tool('send_message')).toHaveAttribute('data-mode', 'ask');
  await expect(tool('send_message').getByRole('button')).toHaveCount(2);
  await expect(one('send_message', '允许')).toHaveCount(0);
  await expect(tool('send_message').locator('.tool-lock')).toBeVisible();
  await shotTo(SHOTS, page, '09-工具权限');

  await one('create_note', '禁止').click();
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'off');
  await one('create_note', '每次询问').click();
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'ask');
  await one('create_note', '允许').click();
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'direct');
  await all('read', '禁止').click();
  await expect(tool('search_notes')).toHaveAttribute('data-mode', 'off');
  await all('write', '禁止').click();
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'off');
  await expect(tool('send_message')).toHaveAttribute('data-mode', 'off');
  await all('write', '允许').click();
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'direct');
  await expect(tool('send_message')).toHaveAttribute('data-mode', 'ask');

  await page.reload();
  await openSettings(page, 'connectors');
  await row(page, 'notes').getByRole('button', { name: /^notes/ }).click();
  await expect(tool('search_notes')).toHaveAttribute('data-mode', 'off');
  await expect(tool('create_note')).toHaveAttribute('data-mode', 'direct');
  await expect(tool('send_message')).toHaveAttribute('data-mode', 'ask');
});

test('停用再启用；断开要就地确认，断开后「已添加」没了它、目录里又能连、钥匙串那条也没了', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connectNow(page, 'notion', 'Notion');
  await row(page, 'notion').getByRole('button', { name: /^Notion/ }).click();
  const enable = pushed(page).getByRole('switch', { name: '启用 Notion' });
  await enable.click();
  await expect(enable).toHaveAttribute('aria-checked', 'false');
  await back(page, '连接器').click();
  await expect(row(page, 'notion')).toContainText('已停用');
  await row(page, 'notion').getByRole('button', { name: /^Notion/ }).click();
  await enable.click();
  await expect(enable).toHaveAttribute('aria-checked', 'true');

  await pushed(page).getByRole('button', { name: '断开连接', exact: true }).click();
  const ask = pushed(page).getByRole('group', { name: '确认断开' });
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  await expect(ask).toHaveCount(0);
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(true);
  await pushed(page).getByRole('button', { name: '断开连接', exact: true }).click();
  await ask.getByRole('button', { name: '断开', exact: true }).click();

  await expect(pushed(page)).toHaveCount(0);
  await expect(row(page, 'notion')).toHaveCount(0);
  await expect(connect(page, 'notion', 'Notion')).toBeVisible();
  expect(yuan.mcpSecrets.has('mcp-notion')).toBe(false);
});

test('登录失效：那一行写要登录，点「登录」重新走一遍就回到正常', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connectNow(page, 'linear', 'Linear');
  await row(page, 'linear').getByRole('button', { name: /^Linear/ }).click();
  const enable = pushed(page).getByRole('switch', { name: '启用 Linear' });
  await enable.click();
  await expect(enable).toHaveAttribute('aria-checked', 'false');
  yuan.oauth.revoke();
  yuan.oauth.mode = 'hold';
  // 关掉再打开，元拿着作废的令牌去敲一次，敲不开就带主人去登录；他先把那一页关了。
  const login = await popupFrom(page, enable);
  await expect(login.getByRole('link', { name: '授权', exact: true })).toBeVisible();
  await login.close();
  await back(page, '连接器').click();
  await expect(row(page, 'linear')).toHaveAttribute('data-state', 'auth');
  await shotTo(SHOTS, page, '10-需要登录');

  await answer(await popupFrom(page, row(page, 'linear').getByRole('button', { name: '登录 Linear', exact: true })), '授权');
  await expect(row(page, 'linear')).toHaveAttribute('data-state', 'on');
  await expect(row(page, 'linear')).toContainText('2 个工具');
});

test('Google：打开 Google、下载一个文件就自动开登录页，授权后四家出现在「已添加」、这一页自己退回列表', async ({ page, yuan, context }) => {
  yuan.oauth.mode = 'hold';
  await openGoogle(page, yuan, context);
  await expect(pushed(page)).toContainText('等待下载');
  await shotTo(SHOTS, page, '11-Google等下载');

  download(yuan, 'client_secret_x.json');
  await expect.poll(() => yuan.mac.state.opened).toHaveLength(1);
  await expect(pushed(page)).toContainText('等待登录');
  await authorize(page, yuan.mac.state.opened[0] as string);

  await expect(pushed(page)).toHaveCount(0);
  for (const id of GOOGLE_IDS) await expect(row(page, id)).toHaveCount(1);
  expect(yuan.oauth.ownAuthorizes).toHaveLength(1);
});

test('Google 下错了文件：说原因、接着等，下对的那个照样往下走', async ({ page, yuan, context }) => {
  yuan.oauth.mode = 'hold';
  await openGoogle(page, yuan, context);
  await expect(pushed(page)).toContainText('等待下载');

  writeFileSync(join(yuan.home, 'Downloads', 'client_secret_wrong.json'), '{"hello":1}');
  await expect(pushed(page).getByRole('alert')).toHaveText('这不是 Google 下载的客户端文件');
  await expect(pushed(page)).toContainText('等待下载');

  download(yuan, 'client_secret_x.json');
  await expect.poll(() => yuan.mac.state.opened).toHaveLength(1);
  await expect(pushed(page)).toContainText('等待登录');
  await expect(pushed(page).getByText('这不是 Google 下载的客户端文件')).toHaveCount(0);
});

for (const how of ['选', '拖'] as const) test(`Google 已经下载过文件：${how}给元也行`, async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'google', 'Google').click();
  await pushed(page).getByRole('button', { name: '选择已下载的文件', exact: true }).click();
  if (how === '选') await pushed(page).getByLabel('JSON 文件').setInputFiles({ name: 'client_secret_x.json', mimeType: 'application/json', buffer: Buffer.from(CLIENT) });
  else await pushed(page).locator('.conn-drop').evaluate((el, text) => {
    const data = new DataTransfer(); data.items.add(new File([text], 'client_secret_x.json', { type: 'application/json' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, CLIENT);
  await expect.poll(() => yuan.mac.state.opened).toHaveLength(1);
  await expect(pushed(page)).toContainText('等待登录');
});

test('Google 点「取消」回到最初：等下载时、等登录时都是', async ({ page, yuan, context }) => {
  yuan.oauth.mode = 'hold';
  await openGoogle(page, yuan, context);
  const cancel = pushed(page).getByRole('button', { name: '取消', exact: true });
  const fresh = async () => {
    await expect(pushed(page).getByRole('button', { name: '选择已下载的文件', exact: true })).toBeVisible();
    await expect(pushed(page)).not.toContainText('等待');
  };
  await cancel.click();
  await fresh();

  await pushed(page).getByRole('link', { name: '打开 Google' }).click();
  await expect(pushed(page)).toContainText('等待下载');
  download(yuan, 'client_secret_x.json');
  await expect(pushed(page)).toContainText('等待登录');
  await cancel.click();
  await fresh();
  await back(page, '连接器').click();
  await expect(card(page, 'google')).toHaveAttribute('data-state', 'available');
});

test('Google 手动填写客户端：填完开登录页，授权后四家连上', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'google', 'Google').click();
  await pushed(page).getByRole('button', { name: '手动填写', exact: true }).click();
  await pushed(page).getByLabel('客户端 ID').fill(yuan.oauth.own.clientId);
  await pushed(page).getByLabel('客户端密钥').fill('any-secret');
  await answer(await popupFrom(page, pushed(page).getByRole('button', { name: '连接', exact: true })), '授权');
  await expect(pushed(page)).toHaveCount(0);
  for (const id of GOOGLE_IDS) await expect(row(page, id)).toHaveCount(1);
});

const WHO = ['a@x.com', 'b@x.com'] as const;
const ALONE = 'Gmail a@x.com';

test('Google 再加一个账号：Gmail 页点「添加账号」、给文件、授权，两个账号分得清、换得动，只断其中一个', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  // 个人模式的客户端只认建它的那个账号。
  yuan.oauth.own.clients.set('client-b', { secret: 's-b', user: 'b@x.com' });
  yuan.oauth.own.email = 'a@x.com';
  await openConnectors(page, yuan);
  await connect(page, 'google', 'Google').click();
  await pushed(page).getByRole('button', { name: '手动填写', exact: true }).click();
  await pushed(page).getByLabel('客户端 ID').fill(yuan.oauth.own.clientId);
  await pushed(page).getByLabel('客户端密钥').fill('any-secret');
  await answer(await popupFrom(page, pushed(page).getByRole('button', { name: '连接', exact: true })), '授权');
  for (const id of GOOGLE_IDS) await expect(row(page, id)).toHaveCount(1);
  const name = (id: string) => row(page, id).locator('.entry-name');
  await expect(name('gmail')).toHaveText(ALONE);

  const at = (id: string) => pushed(page).locator(`[data-connector-page="${id}"]`);
  const hero = pushed(page).locator('.set-hero-line');
  const others = pushed(page).locator('li[data-account]');
  await row(page, 'gmail').locator('button.entry-open').click();
  await expect(others).toHaveCount(0);
  await pushed(page).getByRole('button', { name: '添加账号', exact: true }).click();
  await expect(at('google-2')).toContainText('添加 Google 账号');
  await expect(back(page, 'Gmail')).toBeVisible();
  // 先到选账号那一页，不然建出来的又是第一个账号的客户端。
  await expect(pushed(page).getByRole('link', { name: '打开 Google' })).toHaveAttribute('href', /^https:\/\/accounts\.google\.com\/AccountChooser\?continue=/);
  await expect(pushed(page)).toContainText('在打开的页面里选择要添加的账号');

  yuan.oauth.own.email = 'b@x.com';
  await pushed(page).getByRole('button', { name: '选择已下载的文件', exact: true }).click();
  await pushed(page).getByLabel('JSON 文件').setInputFiles({ name: 'client_secret_b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ installed: { client_id: 'client-b', client_secret: 's-b' } })) });
  await expect.poll(() => yuan.mac.state.opened).toHaveLength(1);
  await authorize(page, yuan.mac.state.opened[0] as string);

  // 登完自己退回 Gmail 那页，另一个账号列在下面。
  await expect(at('gmail')).toBeVisible();
  await expect(hero).toHaveText(WHO[0]);
  await expect(others).toHaveCount(1);
  await expect(others.locator('.entry-name')).toHaveText(WHO[1]);
  await shotTo(SHOTS, page, '12-两个账号');
  await back(page, '连接器').click();
  for (const id of GOOGLE_IDS) {
    await expect(row(page, id)).toHaveCount(1);
    await expect(row(page, `${id}-2`)).toHaveCount(1);
  }
  await expect(name('gmail')).toHaveText(`Gmail ${WHO[0]}`);
  await expect(name('gmail-2')).toHaveText(`Gmail ${WHO[1]}`);

  // 在页里换账号是原地换，退一下还是回列表。
  await row(page, 'gmail').locator('button.entry-open').click();
  await others.locator('button.entry-open').click();
  await expect(at('gmail-2')).toBeVisible();
  await expect(hero).toHaveText(WHO[1]);
  await expect(others.locator('.entry-name')).toHaveText(WHO[0]);

  await pushed(page).getByRole('button', { name: '断开连接', exact: true }).click();
  const ask = pushed(page).getByRole('group', { name: '确认断开' });
  await expect(ask).toContainText(`断开 Gmail（${WHO[1]}）？`);
  await ask.getByRole('button', { name: '断开', exact: true }).click();
  await expect(pushed(page)).toHaveCount(0);
  await expect(row(page, 'gmail-2')).toHaveCount(0);
  await expect(name('gmail')).toHaveText(ALONE);
  await expect(row(page, 'google-calendar-2')).toHaveCount(1);
  expect(yuan.mcpSecrets.has('mcp-gmail')).toBe(true);
  expect(yuan.mcpSecrets.has('mcp-gmail-2')).toBe(false);
});

test('登录页开着时：卡上写「等待登录」，这一页上点卡进它那一页，「重新打开登录页」开的都是同一页', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'google', 'Google').click();
  await pushed(page).getByRole('button', { name: '选择已下载的文件', exact: true }).click();
  await pushed(page).getByLabel('JSON 文件').setInputFiles({ name: 'client_secret_x.json', mimeType: 'application/json', buffer: Buffer.from(CLIENT) });
  await expect.poll(() => yuan.mac.state.opened).toHaveLength(1);
  const url = yuan.mac.state.opened[0] as string;
  const reopen = async (target: Locator) => {
    const popup = await popupFrom(page, target);
    await popup.waitForURL(url);
    await popup.close();
  };
  await reopen(pushed(page).getByRole('button', { name: '重新打开登录页', exact: true }));
  await back(page, '连接器').click();
  await expect(card(page, 'google')).toContainText('等待登录');
  await connect(page, 'google', 'Google').click();
  await reopen(pushed(page).getByRole('button', { name: '重新打开登录页', exact: true }));
  expect(yuan.mac.state.opened).toHaveLength(1);
});

test.describe('Google 少勾了权限', () => {
  test.use({ oauthTools: { gmail: [['search_threads', '搜索邮件', '搜索邮件', true], ['send_message', '发送邮件', '发送邮件']] } });

  test('列表和那家页里写「1 个未授权」，重新授权全勾上就没了', async ({ page, yuan }) => {
    // 邮件只给了读，别的都给。
    yuan.oauth.own.tokenScope = ['gmail.readonly', 'calendar.events', 'drive.readonly', 'documents'].map(x => `https://www.googleapis.com/auth/${x}`).join(' ');
    await openConnectors(page, yuan);
    await connect(page, 'google', 'Google').click();
    await pushed(page).getByRole('button', { name: '手动填写', exact: true }).click();
    await pushed(page).getByLabel('客户端 ID').fill(yuan.oauth.own.clientId);
    await pushed(page).getByLabel('客户端密钥').fill('any-secret');
    await pushed(page).getByRole('button', { name: '连接', exact: true }).click();

    await expect(row(page, 'gmail')).toContainText('1 个工具，1 个未授权');
    await row(page, 'gmail').getByRole('button', { name: /^Gmail/ }).click();
    await expect(pushed(page)).toContainText('1 个未授权');
    await expect(pushed(page).locator('[data-tool="send_message"]')).toHaveCount(0);
    await shotTo(SHOTS, page, '11-少勾权限');

    yuan.oauth.own.tokenScope = undefined;
    await pushed(page).getByRole('button', { name: '重新授权', exact: true }).click();
    await expect(pushed(page).locator('[data-tool="send_message"]')).toBeVisible();
    await expect(pushed(page)).not.toContainText('未授权');
    await expect(pushed(page).getByRole('button', { name: '重新授权' })).toHaveCount(0);
    await back(page, '连接器').click();
    await expect(row(page, 'gmail')).toContainText('2 个工具');
  });
});

test('要登记回调地址的一家：点一下就复制到剪贴板', async ({ page, yuan, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openConnectors(page, yuan);
  await connect(page, 'x', 'X').click();
  const chip = pushed(page).getByRole('button', { name: '复制回调地址', exact: true });
  const url = (await chip.innerText()).trim();
  expect(url).toMatch(/^http:\/\/.+\/oauth\/callback$/);
  await chip.click();
  await expect(chip).toHaveAttribute('data-copied', '');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
});

test('专岗资料页交接一个连接器：每行的状态跟着开关和别的专岗走', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connectNow(page, 'notion', 'Notion');
  await connectNow(page, 'linear', 'Linear');
  const other = await page.evaluate(async () => {
    const add = async (name: string) => (await (await fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })).json()) as { id: string };
    await add('记账');
    return (await add('调研')).id;
  });
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings')).toBeHidden();
  await page.locator('nav.side ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: '记账' }).click();
  await page.locator('button.who-main[aria-controls="workspace"]').click();
  await openConfig(page);
  await page.locator('[data-page="bot-mcp"]').click();
  const line = page.locator('li[data-mcp="notion"]');
  const state = line.locator('.skill-line').last();
  const rest = page.locator('li[data-mcp="linear"] .skill-line').last();
  const toggle = () => line.getByRole('switch', { name: 'Notion' }).click();

  await expect(state).toHaveText('跟随元');
  await expect(rest).toHaveText('跟随元');
  await toggle();
  await expect(state).toHaveText('元不再使用');
  await expect(rest).toHaveText('未开启');
  await toggle();
  await expect(state).toHaveText('跟随元');
  await expect(rest).toHaveText('跟随元');

  // 另一个专岗也开了同一个。
  await page.evaluate((id) => fetch(`/api/bots/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mcp: ['notion'] }) }), other);
  await expect(state).toHaveText('未开启 · 调研 使用中');
  await expect(rest).toHaveText('跟随元');
  await toggle();
  await expect(state).toHaveText('与 调研 共用 · 元不再使用');
  await expect(rest).toHaveText('未开启');
  await toggle();
  await expect(state).toHaveText('未开启 · 调研 使用中');
});

test('窄窗：连接器页和一台的页都不横向溢出，滚到底的东西点得到', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connectNow(page, 'notion', 'Notion');
  await page.setViewportSize({ width: 390, height: 844 });
  const fits = (scroller: Locator) => scroller.evaluate(el => [el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - window.innerWidth]);
  /** 滚到眼前后，它正中间点到的就是它自己。 */
  const reachable = (target: Locator) => target.evaluate(el => {
    el.scrollIntoView({ block: 'end' });
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  const list = section(page).locator('.sheet-body');
  expect(await fits(list)).toEqual([0, 0]);
  await shotTo(SHOTS, page, '12-窄窗连接器');
  expect(await reachable(section(page).locator('li.conn-cell').last().getByRole('button'))).toBe(true);

  await row(page, 'notion').getByRole('button', { name: /^Notion/ }).click();
  expect(await fits(pushed(page).locator('.set-page-body'))).toEqual([0, 0]);
  await shotTo(SHOTS, page, '13-窄窗一台的页');
  expect(await reachable(pushed(page).getByRole('button', { name: '断开连接', exact: true }))).toBe(true);
});

/** 过几秒才应声的 stdio 服务，用来停在「连接中」上看。 */
const SLOW_MS = 6000;
const stdio = (yuan: Yuan, code: string, ...args: string[]) =>
  ({ command: process.execPath, args: ['-e', code, ...args], env: { FAKE_NOTES_LOG: join(yuan.data, 'calls.log') } });
const slow = (yuan: Yuan) => stdio(yuan, `setTimeout(() => import(process.argv[1]), ${SLOW_MS})`, NOTES);
/** 在「自定义」那一页贴配置、回车。 */
async function pasteServers(page: Page, mcpServers: Record<string, unknown>) {
  await section(page).getByRole('button', { name: '自定义', exact: true }).click();
  const box = pushed(page).getByRole('textbox', { name: '链接、命令或配置' });
  await box.fill(JSON.stringify({ mcpServers }));
  await box.press('Enter');
  return box;
}
async function reopenConnectors(page: Page) {
  await page.reload();
  await openSettings(page, 'connectors');
}
const enableSwitch = (page: Page, name: string) => pushed(page).getByRole('switch', { name: `启用 ${name}` });
/** 加一台慢的、等它连上，再关掉打开：停在它那一页的「连接中」。 */
async function reconnecting(page: Page, yuan: Yuan) {
  await openConnectors(page, yuan);
  await pasteServers(page, { notes: slow(yuan) });
  await expect(pushed(page).locator('[data-tool="search_notes"]')).toBeVisible({ timeout: 30_000 });
  await enableSwitch(page, 'notes').click();
  await expect(enableSwitch(page, 'notes')).toHaveAttribute('aria-checked', 'false');
  await enableSwitch(page, 'notes').click();
  await expect(pushed(page)).toContainText('连接中');
}

test('正在连的一家：单页和列表都写「连接中」，开关开着、能关，关了就不连了', async ({ page, yuan }) => {
  await reconnecting(page, yuan);
  await expect(enableSwitch(page, 'notes')).toHaveAttribute('aria-checked', 'true');
  await back(page, '连接器').click();
  await expect(row(page, 'notes')).toContainText('连接中');
  await row(page, 'notes').getByRole('button', { name: /^notes/ }).click();
  await expect(pushed(page)).toContainText('连接中');
  await enableSwitch(page, 'notes').click();
  await expect(enableSwitch(page, 'notes')).toHaveAttribute('aria-checked', 'false');
  // 过了它本来该连上的时候，还是停着。
  await page.waitForTimeout(SLOW_MS + 2000);
  await reopenConnectors(page);
  await expect(row(page, 'notes')).toHaveAttribute('data-state', 'off');
  await expect(row(page, 'notes')).toContainText('已停用');
});

test('正在连的一家也能断开，过后不会自己回来', async ({ page, yuan }) => {
  await reconnecting(page, yuan);
  await pushed(page).getByRole('button', { name: '断开连接', exact: true }).click();
  await pushed(page).getByRole('group', { name: '确认断开' }).getByRole('button', { name: '断开', exact: true }).click();
  await expect(pushed(page)).toHaveCount(0);
  await expect(row(page, 'notes')).toHaveCount(0);
  await page.waitForTimeout(SLOW_MS + 2000);
  await reopenConnectors(page);
  await expect(card(page, 'notion')).toBeVisible();
  await expect(row(page, 'notes')).toHaveCount(0);
});

test('一次贴两台、有一台没加上：留在「自定义」页写哪台为什么，输入框清空；加上的在列表里', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  const box = await pasteServers(page, { good: stdio(yuan, 'import(process.argv[1])', NOTES), bad: { command: '/nonexistent/yuan-bad' } });
  await expect(pushed(page).getByRole('alert')).toContainText(/bad：.+/, { timeout: 30_000 });
  await expect(box).toHaveValue('');
  await expect(pushed(page).getByRole('form', { name: '自定义连接器' })).toBeVisible();
  await back(page, '连接器').click();
  await expect(row(page, 'good')).toContainText('3 个工具');
});

test('列表打开时排好就不动：点「重试」连上的那一行还在原来的位置', async ({ page, yuan }) => {
  const flag = join(yuan.data, 'bravo-down');
  const flaky = stdio(yuan, `if (require('node:fs').existsSync(process.argv[1])) process.exit(1); import(process.argv[2])`, flag, NOTES);
  await openConnectors(page, yuan);
  // 一台一台加：一起贴的话谁先连上谁排前面。
  for (const [name, spec] of [['alpha', stdio(yuan, 'import(process.argv[1])', NOTES)], ['bravo', flaky]] as const) {
    await pasteServers(page, { [name]: spec });
    await expect(pushed(page).locator('[data-tool="search_notes"]')).toBeVisible({ timeout: 30_000 });
    await back(page, '连接器').click();
  }
  await expect(row(page, 'bravo')).toHaveAttribute('data-state', 'on');
  writeFileSync(flag, '');
  await row(page, 'bravo').getByRole('button', { name: /^bravo/ }).click();
  await enableSwitch(page, 'bravo').click();
  await expect(enableSwitch(page, 'bravo')).toHaveAttribute('aria-checked', 'false');
  await enableSwitch(page, 'bravo').click();
  await expect(pushed(page).getByRole('button', { name: '重试', exact: true })).toBeEnabled({ timeout: 30_000 });

  const names = () => added(page).locator('li[data-server]').evaluateAll(items => items.map(li => li.getAttribute('data-server')));
  await reopenConnectors(page);
  // 要动手的排前面。
  await expect.poll(names).toEqual(['bravo', 'alpha']);
  rmSync(flag);
  await row(page, 'bravo').getByRole('button', { name: '重试 bravo', exact: true }).click();
  await expect(row(page, 'bravo')).toHaveAttribute('data-state', 'on', { timeout: 30_000 });
  expect(await names()).toEqual(['bravo', 'alpha']);
  await reopenConnectors(page);
  await expect.poll(names).toEqual(['alpha', 'bravo']);
});

test('打开时就在「已添加」里的，下面目录不再列', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await connectNow(page, 'notion', 'Notion');
  await reopenConnectors(page);
  await expect(row(page, 'notion')).toBeVisible();
  await expect(card(page, 'linear')).toBeVisible();
  await expect(card(page, 'notion')).toHaveCount(0);
});

test('换贴一条链接，上一条的报错不跟过来', async ({ page, yuan }) => {
  await openConnectors(page, yuan);
  await search(page).fill('http://127.0.0.1:1/mcp');
  const line = card(page, '+spec').locator('.conn-line');
  await card(page, '+spec').getByRole('button').click();
  await expect(line).toHaveAttribute('data-bad', '', { timeout: 30_000 });
  await search(page).fill('http://127.0.0.1:2/mcp');
  await expect(line).toHaveText('自定义连接器');
  await expect(line).not.toHaveAttribute('data-bad');
});

test('gh 的登录用不了：点 GitHub 进它那一页，原因写在页上', async ({ page, yuan }) => {
  mkdirSync(join(yuan.home, '.config', 'gh'), { recursive: true });
  writeFileSync(join(yuan.home, '.config', 'gh', 'hosts.yml'), 'github.com:\n  user: fake\n');
  writeFileSync(join(yuan.home, 'tools', 'gh'), '#!/bin/sh\nexit 1\n');
  await openConnectors(page, yuan);
  await connect(page, 'github', 'GitHub').click();
  await expect(pushed(page).getByLabel('GitHub 访问令牌')).toBeVisible();
  await expect(pushed(page).getByRole('alert')).toContainText('gh 还没有登录');
});

test('Google 在等下载时点卡进它那一页，不再另开一页', async ({ page, yuan, context }) => {
  await openGoogle(page, yuan, context);
  await back(page, '连接器').click();
  await expect(card(page, 'google')).toContainText('等待下载');
  await connect(page, 'google', 'Google').click();
  await expect(pushed(page)).toContainText('等待下载');
});

test('Google 的客户端已经在手上：页上是「连接」和「重新下载文件」，摊开后能「取消」退回去', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'google', 'Google').click();
  await pushed(page).getByRole('button', { name: '手动填写', exact: true }).click();
  await pushed(page).getByLabel('客户端 ID').fill(yuan.oauth.own.clientId);
  await pushed(page).getByLabel('客户端密钥').fill('any-secret');
  await answer(await popupFrom(page, pushed(page).getByRole('button', { name: '连接', exact: true })), '拒绝');
  await expect(pushed(page).getByRole('alert')).toHaveText('已取消授权');

  const go = pushed(page).getByRole('button', { name: '连接', exact: true });
  await expect(go).toBeVisible();
  await pushed(page).getByRole('button', { name: '重新下载文件', exact: true }).click();
  await expect(pushed(page).getByRole('link', { name: '打开 Google' })).toBeVisible();
  await pushed(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(go).toBeVisible();
});

test('X 的客户端已经在手上：页上是「连接」和「重新填写」，摊开后能「取消」退回去', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'x', 'X').click();
  const form = pushed(page).getByRole('form', { name: 'X', exact: true });
  await form.getByLabel('Client ID').fill(yuan.oauth.own.clientId);
  const popup = await popupFrom(page, form.getByRole('button', { name: '连接', exact: true }));
  await expect(pushed(page)).toContainText('等待登录');
  await expect(pushed(page).getByRole('button', { name: '重新打开登录页', exact: true })).toBeVisible();
  await answer(popup, '拒绝');
  await expect(pushed(page).getByRole('alert')).toHaveText('已取消授权');

  const go = pushed(page).getByRole('button', { name: '连接', exact: true });
  await expect(go).toBeVisible();
  await expect(form).toHaveCount(0);
  await pushed(page).getByRole('button', { name: '重新填写', exact: true }).click();
  await expect(form).toBeVisible();
  await pushed(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(go).toBeVisible();
});

test('等登录时点「取消」是整个作罢：填过的客户端也忘掉，回到起点', async ({ page, yuan }) => {
  yuan.oauth.mode = 'hold';
  await openConnectors(page, yuan);
  await connect(page, 'x', 'X').click();
  const form = pushed(page).getByRole('form', { name: 'X', exact: true });
  await form.getByLabel('Client ID').fill(yuan.oauth.own.clientId);
  await closeLoaded(await popupFrom(page, form.getByRole('button', { name: '连接', exact: true })));
  await pushed(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(form.getByLabel('Client ID')).toHaveValue('');
  await expect(pushed(page).getByRole('button', { name: '重新填写', exact: true })).toHaveCount(0);
});
