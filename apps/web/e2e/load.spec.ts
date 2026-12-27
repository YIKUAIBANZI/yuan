// 看板怎么拿数据：首屏请求数、一句话之后只补缺口、拆出去的几块和重新构建后的旧页面。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openConfig, openSettings } from './shared.ts';

const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true });
const requests = (page: Page) => {
  const all: { method: string; path: string; query: string }[] = [];
  page.on('request', r => { const url = new URL(r.url()); if (url.pathname.startsWith('/api/') && url.pathname !== '/api/stream') all.push({ method: r.method(), path: url.pathname, query: url.search }); });
  return all;
};
const settings = (page: Page) => page.getByRole('button', { name: '设置', exact: true });
const marked = (page: Page) => page.evaluate(() => (window as unknown as { marked?: true }).marked === true);
const mark = (page: Page) => page.evaluate(() => { (window as unknown as { marked?: true }).marked = true; });

test('首屏的请求不超过 12 个；打开资料页才拉资料，拉到前那几行也在', async ({ yuan, page }) => {
  const sent = requests(page);
  await yuan.open(page);
  await expect(log(page).locator('article').last()).toBeVisible();
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(1500);
  expect(sent.length, sent.map(r => r.path).join('\n')).toBeLessThanOrEqual(12);
  expect(sent.filter(r => r.path === '/api/profile' || r.path.startsWith('/api/texts/'))).toEqual([]);
  await page.locator('header.chat-head').getByRole('button', { name: /^元的资料/ }).click();
  await openConfig(page);
  await expect(page.getByLabel('元的资料', { exact: true }).locator('.profile-cards li').first()).toBeVisible();
  await expect.poll(() => sent.some(r => r.path === '/api/profile')).toBe(true);
});

test('合着要的那一次：没配对回 401，每一份和单独要的一样', async ({ yuan, page, playwright }) => {
  await yuan.open(page);
  const base = new URL(page.url()).origin;
  const stranger = await playwright.request.newContext();
  const denied = await stranger.get(`http://127.0.0.1:${new URL(base).port}/api/bootstrap`, { headers: { host: new URL(base).host } });
  expect(denied.status()).toBe(401);
  await stranger.dispose();
  const got = await page.evaluate(async () => {
    const json = async (path: string) => (await fetch(path)).json() as Promise<unknown>;
    const all = await json('/api/bootstrap?conv=main') as Record<string, unknown>;
    return { all, one: { messages: await json('/api/messages'), inbox: await json('/api/inbox'), threads: await json('/api/threads'), forgets: await json('/api/memory/forget/proposals'), receipts: await json('/api/receipts?thread_id=thr-main'), conversations: await json('/api/conversations') } };
  });
  for (const [key, value] of Object.entries(got.one)) expect(got.all[key], key).toEqual(value);
});

test('core 还没有合着要的接口时，照旧一份份要，看板一样出来', async ({ yuan, page }) => {
  await page.route('**/api/bootstrap*', route => route.fulfill({ status: 404, json: { error: '接口不存在' } }));
  await yuan.open(page);
  await expect(log(page).getByText('历史回复 24')).toBeVisible();
});

test('说一句话：只读缺的那一段，任务、线索、删除预览都不重拉；另一个窗口也看得到', async ({ yuan, page, context }) => {
  await yuan.open(page);
  const other = await context.newPage();
  await yuan.open(other);
  await page.waitForTimeout(1000);
  const sent = requests(page);
  yuan.llm.plan.push({ text: '好的，记下了。' });
  await yuan.send(page, '量一下');
  await expect(log(page).getByText('好的，记下了。')).toBeVisible();
  await expect(log(other).getByText('好的，记下了。')).toBeVisible();
  await expect(log(other).getByText('量一下')).toBeVisible();
  await page.waitForTimeout(1500);
  const gets = sent.filter(r => r.method === 'GET');
  expect(gets.filter(r => ['/api/tasks', '/api/threads', '/api/memory/forget/proposals', '/api/profile'].includes(r.path))).toEqual([]);
  const reads = gets.filter(r => r.path === '/api/messages');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter(r => !r.query.includes('after='))).toEqual([]);
  await expect(log(page).getByText('历史回复 24')).toBeVisible();
  await expect(log(page).locator('article').filter({ hasText: '量一下' })).toHaveCount(1);
});

test('设置单独成包，页面空下来就取好：之后断了资源也点得开', async ({ yuan, page }) => {
  const chunk = page.waitForResponse(r => /\/assets\/sheet-[^/]+\.js$/.test(r.url()));
  await yuan.open(page);
  await chunk;
  await page.route('**/assets/**', route => route.abort());
  await openSettings(page, 'general');
});

test('重新构建后旧分包没了：旧页面点设置整页换新的，草稿还在；取不到也不来回刷', async ({ yuan, page }) => {
  // core 对没有的文件回入口页，和旧分包删掉之后一样。
  let gone = true;
  await page.route('**/assets/sheet-*.js', async route => gone ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }) : route.continue());
  await yuan.open(page);
  await box(page).fill('写到一半的话');
  await mark(page);
  await settings(page).click();
  await expect.poll(() => marked(page).catch(() => true)).toBe(false);
  await expect(box(page)).toHaveValue('写到一半的话');
  await mark(page);
  await settings(page).click();
  await page.waitForTimeout(1500);
  expect(await marked(page)).toBe(true);
  gone = false;
  await page.reload();
  await expect(box(page)).toHaveValue('写到一半的话');
  await openSettings(page, 'general');
});
