import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

// 元在主人 Chrome 里的光标和标签页标记，画法在 core 的 page-cursor.js；只有真浏览器里才看得出来。
const SCRIPT = `globalThis.yuanCursor = {};\n${readFileSync(new URL('../../core/src/computer/page-cursor.js', import.meta.url), 'utf8')}`;
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#ff4500"/></svg>';

async function open(page: Page, head: string) {
  await page.route('http://site.test/**', route => route.fulfill(new URL(route.request().url()).pathname === '/'
    ? { contentType: 'text/html;charset=utf-8', body: `<head>${head}</head><body><button style="position:absolute;left:100px;top:100px">好</button></body>` }
    : { contentType: 'image/svg+xml', body: ICON }));
  await page.addInitScript({ content: SCRIPT });
  await page.goto('http://site.test/');
}
const hand = (page: Page, what: string) => page.evaluate(`yuanCursor.${what}`);
const icons = (page: Page) => page.evaluate(() => [...document.querySelectorAll('link[rel~="icon"]')].map(l => (l as HTMLLinkElement).href.slice(0, 21)));
const MARK = ['data:image/png;base64'];

test('正在用的页：标签图标换成带光标的，放手后原样装回、页里不留东西', async ({ page }) => {
  await open(page, '<link rel="shortcut icon" href="/i.svg">');
  const before = await page.evaluate(() => document.documentElement.outerHTML);
  await hand(page, 'stay(100, 100)');
  await expect.poll(() => icons(page)).toEqual(MARK);
  // 光标不挡点击，也不进元读到的界面。
  await page.getByRole('button', { name: '好' }).click();
  expect(await page.locator('body').ariaSnapshot()).toBe('- button "好"');
  await hand(page, 'off()');
  expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(before);
});

test('页面中途自己换图标：标记还在，放手后是它换的那个', async ({ page }) => {
  await open(page, '<link rel="icon" href="/i.svg">');
  await hand(page, 'stay()');
  await expect.poll(() => icons(page)).toEqual(MARK);
  await page.evaluate(() => { document.head.insertAdjacentHTML('beforeend', '<link rel="icon" href="/unread.svg">'); });
  await hand(page, 'stay()');
  await expect.poll(() => icons(page)).toEqual(MARK);
  await hand(page, 'off()');
  expect((await icons(page)).at(-1)).toBe('http://site.test/unre');
});

test('没人来说放手（主人点了取消、元重启）：几秒后自己收拾', async ({ page }) => {
  await page.clock.install();
  await open(page, '');
  await hand(page, 'stay()');
  await expect.poll(() => icons(page)).toEqual(MARK);
  await page.clock.runFor(8000);
  expect(await icons(page)).toEqual([]);
});

test('元自己那台浏览器：跟着页面里的鼠标画，不动标签图标', async ({ page }) => {
  await page.route('http://site.test/**', route => route.fulfill({ contentType: 'text/html', body: '<link rel="icon" href="data:,"><p>hi</p>' }));
  await page.addInitScript({ path: new URL('../../core/src/computer/page-cursor.js', import.meta.url).pathname });
  await page.goto('http://site.test/');
  await page.mouse.move(50, 60);
  await expect(page.locator('html > div[aria-hidden]')).toHaveCount(1);
  expect(await icons(page)).toEqual(['data:,']);
});
