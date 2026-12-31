// 设置 → 浏览器与电脑 →「元的浏览器」的 Profile：点「更换」在选择面板里挑本机已有的，挑了就接着连，写着连没连上、差哪一步。
import type { Page } from '@playwright/test';
import type { BrowserProfileRequest, BrowserRequest, BrowserResponse } from '@yuan/shared';
import { test, expect } from './fixture.ts';
import { openSettings, sectionOf } from './shared.ts';

type Profile = NonNullable<BrowserResponse['profile']>;
type Status = NonNullable<Profile['status']>;

const HINT = '在扩展页右上角打开「开发者模式」，再把访达中选中的 chrome 文件夹拖进去';
const NOT_LINKED: Status = { ok: false, text: '未连接', action: { id: 'connect', label: '连接' } };
const CONNECTING: Status = { ok: false, busy: true, text: '正在连接' };
const MISSING: Status = { ok: false, text: '未检测到扩展', hint: HINT, install: true, action: { id: 'install', label: '安装' } };
const CONNECTED: Status = { ok: true, text: '已连接' };

/** 测试里的 core 不带浏览器：接口整个用假的顶上，记着选了谁、连到哪一步。 */
async function fakeBrowser(page: Page) {
  let effect = 'ask';
  const fake = {
    value: null as string | null,
    status: NOT_LINKED,
    /** 给了就不让换：409 带这句原因。 */
    refuse: null as string | null,
    options: [
      { id: null, label: '独立环境', note: '默认' },
      { id: 'chrome/Default', label: '工作', group: 'Chrome', email: 'lin.work@example.com' },
      { id: 'chrome/Profile 1', label: '工作', group: 'Chrome', email: 'lin@example.com' },
      { id: 'edge/Default', label: '个人', group: 'Edge', email: 'lin.edge@example.com' },
    ] as Profile['options'],
    puts: [] as BrowserRequest[],
    posts: [] as BrowserProfileRequest[],
    /** 扩展装上、连上时 core 推一条 settings.changed；这里改一项别的设置（来回改，没变化 core 不推），让真的那条推过来。 */
    async push(status: Status) {
      fake.status = status;
      effect = effect === 'deny' ? 'ask' : 'deny';
      await page.evaluate(async (effect) => { await fetch('/api/settings/policy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'push', effect }) }); }, effect);
    },
  };
  const view = (): BrowserResponse => ({
    state: 'on', sites: { default: 'ask', rules: [] }, modes: [{ id: 'allow', label: '允许' }, { id: 'ask', label: '询问' }, { id: 'block', label: '禁止' }],
    other: '其他网站', hint: '网站或网址', window: { title: '元的浏览器', open: false, ...(fake.value === null && { action: '登录网站' }) },
    profile: { label: 'Profile', value: fake.value, refresh: '刷新列表', browsers: [{ name: 'Chrome', bundle: 'com.google.Chrome' }, { name: 'Edge', bundle: 'com.microsoft.edgemac' }],
      options: fake.options, ...(fake.value !== null && { status: fake.status }) },
  });
  await page.route('**/api/settings/browser', route => {
    if (route.request().method() !== 'PUT') return route.fulfill({ json: view() });
    const body = route.request().postDataJSON() as BrowserRequest;
    fake.puts.push(body);
    if (fake.refuse) return route.fulfill({ status: 409, json: { error: fake.refuse } });
    if ('profile' in body) { fake.value = body.profile ?? null; fake.status = NOT_LINKED; }
    return route.fulfill({ json: view() });
  });
  await page.route('**/api/settings/browser/profile', route => {
    const body = route.request().postDataJSON() as BrowserProfileRequest;
    fake.posts.push(body);
    if (body.action === 'connect') fake.status = CONNECTING;
    return route.fulfill({ json: view() });
  });
  return fake;
}

const desktop = (page: Page) => sectionOf(page, 'desktop');
const row = (page: Page) => desktop(page).locator('.pf-now');
const change = (page: Page) => row(page).getByRole('button', { name: '更换', exact: true });
const panel = (page: Page) => page.locator('#profile-panel');
const grid = (page: Page) => panel(page).locator('[data-pane=grid]');
const link = (page: Page) => panel(page).locator('[data-pane=link]');
const rail = (page: Page) => panel(page).getByRole('navigation', { name: '浏览器' });
const search = (page: Page) => panel(page).getByRole('searchbox', { name: '搜索 Profile' });
const cell = (page: Page, name: string) => grid(page).getByRole('radio', { name, exact: true });

async function openPanel(page: Page) {
  await change(page).click();
  await expect(search(page)).toBeFocused();
}

test('「更换」打开面板：按浏览器分开带数量，重名的靠邮箱挑；挑完自己接着连', async ({ page, yuan }) => {
  const fake = await fakeBrowser(page);
  await yuan.open(page);
  await openSettings(page, 'desktop');
  await openPanel(page);
  // 图标没到时占位里也有字，只认名字和数量。
  await expect(rail(page).getByRole('button', { name: /Chrome/ })).toHaveText(/Chrome2$/);
  await expect(rail(page).getByRole('button', { name: /Edge/ })).toHaveText(/Edge1$/);
  await expect(grid(page).getByRole('radio')).toHaveText([/工作.*lin\.work@example\.com/, /工作.*lin@example\.com/]);
  await rail(page).getByRole('button', { name: /Edge/ }).click();
  await expect(grid(page).getByRole('radio')).toHaveText([/个人.*lin\.edge@example\.com/]);
  await rail(page).getByRole('button', { name: /Chrome/ }).click();

  await cell(page, '工作 lin@example.com').click();
  await expect(link(page).getByRole('status')).toHaveText('正在连接');
  await expect(link(page)).toContainText('lin@example.com');
  expect(fake.puts).toEqual([{ profile: 'chrome/Profile 1' }]);
  await expect.poll(() => fake.posts).toEqual([{ action: 'connect' }]);
});

test('缺扩展时面板里写步骤、点「安装」；连上了面板自己收回，那一行换成新的', async ({ page, yuan }) => {
  const fake = await fakeBrowser(page);
  await yuan.open(page);
  await openSettings(page, 'desktop');
  await openPanel(page);
  await rail(page).getByRole('button', { name: /Edge/ }).click();
  await cell(page, '个人 lin.edge@example.com').click();
  await expect(link(page).getByRole('status')).toHaveText('正在连接');

  await fake.push(MISSING);
  await expect(link(page).getByRole('status')).toHaveText('未检测到扩展');
  await expect(link(page).getByText(HINT)).toBeVisible();
  await link(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect.poll(() => fake.posts).toEqual([{ action: 'connect' }, { action: 'install' }]);

  await fake.push(CONNECTED);
  await expect(link(page).getByRole('status')).toHaveText('已连接');
  await expect(panel(page)).toBeHidden();
  await expect(row(page)).toContainText('个人');
  await expect(row(page)).toContainText('lin.edge@example.com');
  await expect(row(page).getByRole('status')).toHaveText('已连接');
  await expect(change(page)).toBeFocused();
});

test('换不了的时候原因写在面板里，还停在原来那个上，也不去连', async ({ page, yuan }) => {
  const fake = await fakeBrowser(page);
  Object.assign(fake, { value: 'chrome/Default', status: CONNECTED, refuse: '「订机票」正在使用元的浏览器，请等它完成' });
  await yuan.open(page);
  await openSettings(page, 'desktop');
  await openPanel(page);
  await cell(page, '工作 lin@example.com').click();
  await expect(panel(page).getByRole('alert')).toHaveText('「订机票」正在使用元的浏览器，请等它完成');
  await expect(grid(page).getByRole('radio', { checked: true })).toHaveAccessibleName('工作 lin.work@example.com');
  await expect(search(page)).toBeVisible();
  expect(fake.puts).toEqual([{ profile: 'chrome/Profile 1' }]);
  expect(fake.posts).toEqual([]);
});

test('搜索跨浏览器；刷新后新建的 Profile 当场列出来；搜不到有提示', async ({ page, yuan }) => {
  const fake = await fakeBrowser(page);
  await yuan.open(page);
  await openSettings(page, 'desktop');
  await openPanel(page);
  await search(page).fill('lin');
  await expect(grid(page).getByRole('radiogroup', { name: 'Chrome' }).getByRole('radio')).toHaveCount(2);
  await expect(grid(page).getByRole('radiogroup', { name: 'Edge' }).getByRole('radio')).toHaveCount(1);

  await search(page).fill('new@');
  await expect(grid(page).getByText('没有找到「new@」')).toBeVisible();
  await expect(grid(page).getByRole('radio')).toHaveCount(0);

  fake.options = [...fake.options, { id: 'edge/Profile 1', label: '新建', group: 'Edge', email: 'new@example.com' }];
  await panel(page).getByRole('button', { name: '刷新列表' }).click();
  await expect(cell(page, '新建 new@example.com')).toBeVisible();
  await expect(grid(page).getByText(/^没有找到/)).toHaveCount(0);
});

test('Esc 一层一层退：清搜索，从连接页回到格子，关面板，设置还开着', async ({ page, yuan }) => {
  await fakeBrowser(page);
  await yuan.open(page);
  await openSettings(page, 'desktop');
  await openPanel(page);
  await search(page).fill('work');
  await page.keyboard.press('Escape');
  await expect(search(page)).toHaveValue('');
  await expect(panel(page)).toBeVisible();

  await cell(page, '工作 lin.work@example.com').click();
  await expect(panel(page).getByRole('button', { name: '返回', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cell(page, '工作 lin.work@example.com')).toBeFocused();
  await expect(panel(page)).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(page.locator('#settings')).toBeVisible();
  await expect(change(page)).toBeFocused();
});

test('独立环境才有「登录网站」，面板里点「使用」换回它、不用连；搜「Profile」落到「更换」', async ({ page, yuan }) => {
  const fake = await fakeBrowser(page);
  Object.assign(fake, { value: 'chrome/Default', status: CONNECTED });
  await yuan.open(page);
  await page.locator('#side-search').fill('Profile');
  await page.getByRole('listbox', { name: '搜索' }).getByRole('group', { name: '设置' }).getByRole('option', { name: /^Profile/ }).click();
  await expect(change(page)).toBeFocused();
  const login = row(page).getByRole('button', { name: '登录网站' });
  await expect(login).toHaveCount(0);

  await openPanel(page);
  await rail(page).getByRole('button', { name: '独立环境' }).click();
  await grid(page).getByRole('button', { name: '使用', exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await expect(row(page)).toContainText('独立环境');
  await expect(login).toBeVisible();
  expect(fake.puts).toEqual([{ profile: null }]);
  expect(fake.posts).toEqual([]);
});
