// 对话的贴底：元在输出时主人往上翻一小格不能被拉回去；顶栏浮在对话上面，滚轮停在顶栏上也要能滚对话。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { createGate } from '../../core/test/fakes/fake-llm.ts';

const log = (page: Page) => page.getByRole('log', { name: '对话' });
const fromBottom = (page: Page) => log(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
const scrollTop = (page: Page) => log(page).evaluate(el => el.scrollTop);
const longText = (tail: string) => Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 段，凑够一屏高度用的话。`).join('\n\n') + `\n\n${tail}`;

// 先让对话比一屏长，并且已经落在最底下。
async function fillScreen(page: Page, yuan: Parameters<Parameters<typeof test>[2]>[0]['yuan']) {
  await page.setViewportSize({ width: 1280, height: 600 });
  yuan.llm.plan.push({ text: longText('铺满收尾') });
  await yuan.send(page, '先铺满一屏');
  await expect(log(page).getByText('铺满收尾', { exact: true })).toBeVisible();
  await expect.poll(() => log(page).evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
  await expect.poll(() => fromBottom(page)).toBeLessThan(2);
}

// 一条长回复流到一半停住，等到页面上已经有一屏新字、并贴着底。
async function streamHalf(page: Page, yuan: Parameters<Parameters<typeof test>[2]>[0]['yuan'], tail: string) {
  const gate = createGate();
  yuan.llm.plan.push({ text: longText(tail), pauseAfterChars: 200, gate });
  await yuan.send(page, '再来一长段');
  await expect(log(page).getByText('第 5 段，凑够一屏高度用的话。').last()).toBeVisible();
  await expect.poll(() => fromBottom(page)).toBeLessThan(2);
  return gate;
}

test('元在输出时往上翻一小格，不被拉回去；点「回到最新」才回底', async ({ page, yuan }) => {
  await yuan.open(page);
  await fillScreen(page, yuan);
  const gate = await streamHalf(page, yuan, '流完收尾甲');
  try {
    await log(page).hover();
    await page.mouse.wheel(0, -30);
    await expect.poll(() => fromBottom(page)).toBeGreaterThan(10);
    const top = await scrollTop(page);
    gate.release();
    // 等正式那句换上来：流着的字也含收尾词，只看文字分不出这一轮说完没有。
    await expect(log(page).locator('article[data-message-id]').getByText('流完收尾甲', { exact: true })).toBeVisible();
    await expect(log(page).getByText('流完收尾甲', { exact: true })).toHaveCount(1);
    expect(Math.abs(await scrollTop(page) - top)).toBeLessThanOrEqual(1);
    expect(await fromBottom(page)).toBeGreaterThan(48);
    const latest = page.getByRole('button', { name: '回到最新' });
    await expect(latest).toBeVisible();
    await latest.click();
    await expect.poll(() => fromBottom(page)).toBeLessThan(2);
  } finally { gate.release(); }
});

test('贴着底时照旧跟着输出走', async ({ page, yuan }) => {
  await yuan.open(page);
  await fillScreen(page, yuan);
  const gate = await streamHalf(page, yuan, '流完收尾乙');
  gate.release();
  await expect(log(page).getByText('流完收尾乙', { exact: true })).toBeVisible();
  await expect.poll(() => fromBottom(page)).toBeLessThan(2);
});

test('顶栏浮在对话上面，鼠标停在顶栏上也能滚对话', async ({ page, yuan }) => {
  await yuan.open(page);
  await fillScreen(page, yuan);
  const head = page.locator('header.chat-head');
  const [logTop, headTop] = await Promise.all([log(page).evaluate(el => el.getBoundingClientRect().top), head.evaluate(el => el.getBoundingClientRect().top)]);
  expect(Math.abs(logTop - headTop)).toBeLessThan(1);
  const before = await scrollTop(page);
  await head.hover({ position: { x: 120, y: 40 } });
  await page.mouse.wheel(0, -200);
  await expect.poll(() => scrollTop(page)).toBeLessThan(before);
});

test('长对话里翻上去一段再切到另一条：新的那条落在最底，画面也叫它跟过来', async ({ page, yuan }) => {
  await yuan.open(page);
  const view = await page.evaluate(async () => (await fetch('/api/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'side', parent: 'main', task: '另一条' }) })).json() as Promise<{ id: string }>);
  const main = page.locator('nav.side button.side-yuan');
  const other = page.locator(`nav.side [data-conv="${view.id}"]`).first();
  await fillScreen(page, yuan);
  await other.click();
  yuan.llm.plan.push({ text: longText('另一条收尾') });
  await yuan.send(page, '这边也说一段');
  await expect(log(page).getByText('另一条收尾', { exact: true })).toBeVisible();
  await main.click();
  await expect(log(page).getByText('铺满收尾', { exact: true })).toBeVisible();
  await log(page).hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => fromBottom(page)).toBeGreaterThan(200);
  // Chromium 没有「画面停在旧位置」的毛病，只能看有没有挪那一下：记下往 scrollTop 里写过的值。
  await log(page).evaluate(el => {
    const real = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') as PropertyDescriptor;
    const wrote: number[] = [];
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => real.get?.call(el) as number, set: (v: number) => { wrote.push(v); real.set?.call(el, v); } });
    (window as unknown as { wrote: number[] }).wrote = wrote;
  });
  await other.click();
  await expect(log(page).getByText('另一条收尾', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => { const w = (window as unknown as { wrote: number[] }).wrote; return w.some((v, i) => i > 0 && v - (w[i - 1] as number) === 1); })).toBe(true);
  expect(await fromBottom(page)).toBeLessThan(2);
  await expect(page.getByRole('button', { name: '回到最新' })).toHaveCount(0);
});
