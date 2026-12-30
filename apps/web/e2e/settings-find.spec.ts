// 设置 → 权限平时只有档位和一句话，逐项开关收在「自定义」里；左栏搜索能直接落到某一条设置。
import type { Page } from '@playwright/test';
import type { BrowserResponse } from '@yuan/shared';
import { test, expect } from './fixture.ts';
import { closeSettings, openSettings, sectionOf } from './shared.ts';

const policyOf = (page: Page) => sectionOf(page, 'access').getByRole('region', { name: '执行权限', exact: true });
const tiers = (page: Page) => policyOf(page).getByRole('radiogroup', { name: '执行权限', exact: true });
const tier = (page: Page, name: string) => tiers(page).getByRole('radio', { name: new RegExp(`^${name}`) });
const fold = (page: Page) => policyOf(page).locator('button[data-setting=custom]');

test('权限页：默认只有三档和各自的意思；点开自定义改一项，三档都不勾了，点回均衡就复原', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'access');
  await expect(tiers(page).locator('.set-row-name')).toHaveText(['极速', '均衡', '严格']);
  await expect(tier(page, '均衡')).toHaveAttribute('aria-checked', 'true');
  await expect(tier(page, '均衡')).toContainText('删除、推送、外发与提权需要确认');
  // 逐项的、临时目录那颗，点开之前都不在。
  await expect(policyOf(page).locator('[data-action]')).toHaveCount(0);
  await expect(policyOf(page).getByRole('switch')).toHaveCount(0);

  await fold(page).click();
  const push = policyOf(page).locator('[data-action=push]').getByRole('group');
  await expect(push.getByRole('button', { name: '询问' })).toHaveAttribute('aria-pressed', 'true');
  await expect(policyOf(page).getByRole('switch', { name: '临时目录允许直接删除' })).toHaveAttribute('aria-checked', 'true');
  await push.getByRole('button', { name: '禁止' }).click();
  await expect(tiers(page).getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(fold(page)).toContainText('允许 2 项 · 每次询问 6 项 · 禁止 2 项');

  // 关掉再开：还是收着，但看得出是自定义；点开还是改过的样子。
  await closeSettings(page);
  await openSettings(page, 'access');
  await expect(fold(page)).toHaveAttribute('data-on', '');
  await expect(fold(page)).toContainText('禁止 2 项');
  await expect(policyOf(page).locator('[data-action]')).toHaveCount(0);
  await fold(page).click();
  await expect(push.getByRole('button', { name: '禁止' })).toHaveAttribute('aria-pressed', 'true');

  await tier(page, '均衡').click();
  await expect(tier(page, '均衡')).toHaveAttribute('aria-checked', 'true');
  await expect(fold(page)).not.toHaveAttribute('data-on', '');
  await expect(push.getByRole('button', { name: '询问' })).toHaveAttribute('aria-pressed', 'true');
});

test('权限页窄屏：档位和逐项的字不折行，不出框', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await yuan.open(page);
  await page.keyboard.press('Meta+,');
  await page.locator('#settings .settings-tab', { hasText: /^权限$/ }).click();
  await fold(page).click();
  const heights = await policyOf(page).locator('.seg button').evaluateAll(list => list.map(b => { const r = document.createRange(); r.selectNodeContents(b); return new Set([...r.getClientRects()].map(x => Math.round(x.top))).size; }));
  expect(heights.length).toBeGreaterThan(20);
  expect(new Set(heights)).toEqual(new Set([1]));
  expect(await sectionOf(page, 'access').locator('.sheet-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

const results = (page: Page) => page.getByRole('listbox', { name: '搜索' }).getByRole('group', { name: '设置' });
const search = (page: Page, text: string) => page.locator('#side-search').fill(text);

test('左栏搜索有「设置」一组：分区和里面的条目都搜得到，点了直接落到那一处', async ({ page, yuan }) => {
  await yuan.open(page);
  await search(page, '休眠');
  await expect(results(page).getByRole('option')).toHaveText(['执行任务时防止休眠通用', '接通电源时防止休眠通用']);
  await page.locator('#side-search').press('ArrowDown');
  await page.locator('#side-search').press('Enter');
  // 焦点就在那颗开关上，空格能直接拨。
  const plugged = sectionOf(page, 'general').getByRole('switch', { name: '接通电源时防止休眠' });
  await expect(plugged).toBeFocused();
  await page.keyboard.press('Space');
  await expect(plugged).toHaveAttribute('aria-checked', 'true');
  await closeSettings(page);

  await search(page, '权限');
  await results(page).getByRole('option', { name: '权限', exact: true }).click();
  await expect(sectionOf(page, 'access')).toBeVisible();
  await closeSettings(page);

  await search(page, '外观');
  await results(page).getByRole('option').click();
  await expect(sectionOf(page, 'general').getByRole('radiogroup', { name: '外观' })).toBeInViewport();
  await closeSettings(page);

  // 渠道自己有一页，直接进那一页。
  await search(page, 'telegram');
  await results(page).getByRole('option').click();
  await expect(page.locator('#settings .settings-pushed')).toContainText('Telegram');
  await page.keyboard.press('Escape');
  await closeSettings(page);

  // 收在「自定义」里的那条也落得到。
  await search(page, '临时目录');
  await results(page).getByRole('option').click();
  await expect(policyOf(page).getByRole('switch', { name: '临时目录允许直接删除' })).toBeFocused();
  await closeSettings(page);

  // 从齿轮进来还是回到上次停的分区，不再跳到搜过的那条。
  await openSettings(page, 'usage');
  await closeSettings(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(sectionOf(page, 'usage')).toBeVisible();
});

test('搜「外观」落过去，焦点在现在用着的那一张上', async ({ page, yuan }) => {
  await yuan.open(page);
  await search(page, '外观');
  await results(page).getByRole('option').click();
  await expect(sectionOf(page, 'general').getByRole('radiogroup', { name: '外观' }).getByRole('radio', { checked: true })).toBeFocused();
});

test('搜「任务汇报」落到通用页，焦点在现在选着的那一种上；渠道页里没有它了', async ({ page, yuan }) => {
  await yuan.open(page);
  await search(page, '汇报');
  await expect(results(page).getByRole('option')).toHaveText(['任务汇报通用']);
  await results(page).getByRole('option').click();
  const group = sectionOf(page, 'general').getByRole('radiogroup', { name: '任务汇报' });
  await expect(group).toBeInViewport();
  await expect(group.getByRole('radio', { checked: true })).toBeFocused();
  await page.locator('#settings .settings-tab', { hasText: /^渠道$/ }).click();
  await expect(sectionOf(page, 'channels').locator('li[data-channel=telegram]')).toBeVisible();
  await expect(sectionOf(page, 'channels').locator('[data-setting=report]')).toHaveCount(0);
});

test('选了蓝，搜「颜色」落过去，焦点在「蓝」上', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'general');
  const blue = sectionOf(page, 'general').getByRole('radiogroup', { name: '颜色' }).getByRole('radio', { name: '蓝', exact: true });
  await blue.click();
  await expect(blue).toHaveAttribute('aria-checked', 'true');
  await closeSettings(page);
  await search(page, '颜色');
  await results(page).getByRole('option', { name: /^颜色/ }).click();
  await expect(blue).toBeFocused();
});

test('搜「执行权限」落过去，焦点在现在选着的那一档上', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'access');
  await tier(page, '严格').click();
  await expect(tier(page, '严格')).toHaveAttribute('aria-checked', 'true');
  await closeSettings(page);
  await search(page, '执行权限');
  await results(page).getByRole('option', { name: /^执行权限/ }).click();
  await expect(tier(page, '严格')).toBeFocused();
});

test('搜「网站权限」，两台浏览器都关着时落到「元的浏览器」那个开关', async ({ page, yuan }) => {
  // 测试里的 core 不带浏览器：直接给一份两台都关着的。
  await page.route('**/api/settings/browser', route => route.fulfill({ json: {
    state: 'off', sites: { default: 'ask', rules: [] }, modes: [{ id: 'allow', label: '允许' }, { id: 'ask', label: '询问' }, { id: 'block', label: '禁止' }],
    other: '其他网站', hint: '网站或网址', chrome: { title: '你的 Chrome', label: '', on: false },
  } satisfies BrowserResponse }));
  await yuan.open(page);
  await openSettings(page, 'desktop');
  const desktop = sectionOf(page, 'desktop');
  await expect(desktop.locator('#browser-on')).toHaveAttribute('aria-checked', 'false');
  await expect(desktop.getByRole('region', { name: '网站权限', exact: true })).toHaveCount(0);
  await closeSettings(page);
  await search(page, '网站权限');
  await results(page).getByRole('option').click();
  await expect(desktop.locator('#browser-on')).toBeFocused();
});

test('只有 Mac 应用里才有的设置，浏览器里搜不到', async ({ page, yuan }) => {
  await yuan.open(page);
  await search(page, '快捷键');
  await expect(page.locator('.side-empty')).toBeVisible();
  await search(page, '设备');
  await expect(results(page).getByRole('option')).toHaveText(['设备通用']);
});
