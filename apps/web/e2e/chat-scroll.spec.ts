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
    await expect(log(page).getByText('流完收尾甲', { exact: true })).toHaveCount(1);
    expect(await scrollTop(page)).toBeLessThanOrEqual(top);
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
