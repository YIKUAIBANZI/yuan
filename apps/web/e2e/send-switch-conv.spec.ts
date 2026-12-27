// 发送时固定眼前这条对话：在旁聊 A 里看着更早的一段（不在最新页）发文字+附件，
// 回到最新的读取没回来就切到 B，这句仍然发给 A，B 里不出现。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const side = (page: Page) => page.locator('nav.side');
const subRows = (page: Page) => side(page).locator('ul.side-subs button.side-row');
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const send = (page: Page) => page.locator('form.composer').getByRole('button', { name: '发送', exact: true });

test('B 在旁聊 A 看更早的一段发文字+附件，回到最新的读取没回来就切到 B：POST 带 conv=A、文字和附件都在，B 里没有这句，切回 A 能看到', async ({ page, yuan }) => {
  for (let i = 0; i < 4; i++) yuan.llm.plan.push({ text: `收到${i}` });
  await yuan.open(page);
  const plus = side(page).getByRole('button', { name: '旁聊', exact: true });
  const newSide = async (opening: string) => {
    const before = await subRows(page).count();
    await plus.click();
    await expect(subRows(page)).toHaveCount(before + 1);
    await box(page).fill(opening);
    await send(page).click();
    await expect(log(page).getByText(opening)).toBeVisible();
  };
  await newSide('A 的第一句');
  const ids = async () => subRows(page).evaluateAll(rows => rows.map(r => r.getAttribute('data-conv') ?? ''));
  const [idA = ''] = await ids();
  await newSide('B 的第一句');
  const idB = (await ids()).find(id => id !== idA) ?? '';
  expect(idA).not.toBe(''); expect(idB).not.toBe('');
  await side(page).locator(`button.side-row[data-conv="${idA}"]`).click();
  await expect(log(page).getByText('A 的第一句')).toBeVisible();

  // A 里放一条回复了「不存在于当前页」那句的消息，点它的引用会跳到更早的一段（读 around，回的快照标成「后面还有」）。
  await page.evaluate(async conv => {
    await fetch('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '> 更早的那句\n看这里', client_id: 'quote-1', conv, reply_to: 'ghost-event' }) });
  }, idA);
  const quote = log(page).locator('button.msg-quote-jump');
  await expect(quote).toBeVisible();
  await page.route(url => url.pathname === '/api/messages' && url.searchParams.get('around') === 'ghost-event', async route => {
    const real = await route.fetch({ url: route.request().url().replace(/[?&]around=ghost-event/, '').replace('/api/messages&', '/api/messages?') });
    await route.fulfill({ response: real, json: { ...(await real.json() as object), newer: true } });
  });
  await quote.click();
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();

  // 拦住回到最新的读取；发送不再被它挡住之前先切到 B。
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const latest = (url: URL) => url.pathname === '/api/messages' && url.searchParams.get('conv') === idA && !url.searchParams.has('around');
  await page.route(latest, async route => { if (route.request().method() !== 'GET') return route.fallback(); await held; await route.continue(); });
  const posts: { conv?: string; text: string; files?: { name: string }[] }[] = [];
  await page.route(url => url.pathname === '/api/messages', async route => {
    if (route.request().method() === 'POST') posts.push(route.request().postDataJSON() as (typeof posts)[number]);
    await route.fallback();
  });
  await page.locator('input[type=file]').setInputFiles({ name: '备忘.txt', mimeType: 'text/plain', buffer: Buffer.from('蓝鲸') });
  await box(page).fill('切走之前按的发送');
  await send(page).click();
  await side(page).locator(`button.side-row[data-conv="${idB}"]`).click();
  await expect(log(page).getByText('B 的第一句')).toBeVisible();
  release();

  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ conv: idA, text: '切走之前按的发送', files: [{ name: '备忘.txt' }] });
  await page.waitForTimeout(1000);
  await expect(log(page).getByText('切走之前按的发送')).toHaveCount(0);

  await side(page).locator(`button.side-row[data-conv="${idA}"]`).click();
  await expect(log(page).getByText('切走之前按的发送')).toBeVisible();
});
