// 发消息的几种不顺：没发成的留在对话里、响应丢了但其实存上了、元在输入。
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const SHOTS = join(homedir(), 'runs', 'yuan', '1130-chat-send');
const shot = async (page: Page, name: string) => { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
const banz = (page: Page) => page.locator('article.msg-banz');
const unsent = (page: Page) => page.getByText('没有收到确认');
const saved = (yuan: Yuan, text: string) => (yuan.ledger.db.prepare('SELECT count(*) AS n FROM inbound WHERE body LIKE ?').get(`%${text}%`) as { n: number }).n;
const messages = (url: URL) => url.pathname === '/api/messages';
const blockPost = (page: Page) => page.route(messages, route => route.request().method() === 'POST' ? route.abort() : route.continue());

test('没发成的消息：留在对话里，能撤掉，刷新不回来；后面的消息照常往下走', async ({ page, yuan }) => {
  await yuan.open(page);
  await blockPost(page);
  await yuan.send(page, '第一句没发成');
  const failed = banz(page).filter({ hasText: '第一句没发成' });
  await expect(failed.getByRole('button', { name: '重发', exact: true })).toBeVisible();
  await expect(failed.getByRole('button', { name: '移除', exact: true })).toBeVisible();

  await page.unroute(messages);
  yuan.llm.plan.push({ text: '第二句收到' });
  await yuan.send(page, '第二句发成了');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '第二句收到' })).toBeVisible();
  // 没发成的那句还在、排在后发成的前面。
  const texts = await banz(page).allTextContents();
  const at = (word: string) => texts.findIndex(t => t.includes(word));
  expect(at('第一句没发成')).toBeGreaterThan(-1);
  expect(at('第一句没发成')).toBeLessThan(at('第二句发成了'));
  expect(saved(yuan, '第一句没发成')).toBe(0);

  await failed.getByRole('button', { name: '移除', exact: true }).click();
  await expect(failed).toHaveCount(0);
  await page.reload();
  await expect(banz(page).filter({ hasText: '第二句发成了' })).toBeVisible();
  await expect(banz(page).filter({ hasText: '第一句没发成' })).toHaveCount(0);
});

test('重发：发出去，core 只记一条', async ({ page, yuan }) => {
  await yuan.open(page);
  await blockPost(page);
  await yuan.send(page, '重发这一句');
  const item = banz(page).filter({ hasText: '重发这一句' });
  await expect(item.getByRole('button', { name: '重发', exact: true })).toBeVisible();
  await page.unroute(messages);
  yuan.llm.plan.push({ text: '重发的收到了' });
  await item.getByRole('button', { name: '重发', exact: true }).click();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '重发的收到了' })).toBeVisible();
  await expect(item).toHaveCount(1);
  await expect(unsent(page)).toHaveCount(0);
  expect(saved(yuan, '重发这一句')).toBe(1);
});

test('响应丢了但消息其实存上了：只剩一条，没有「没有收到确认」', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '丢了响应也收到了' });
  await page.route(messages, async route => { if (route.request().method() !== 'POST') { await route.continue(); return; } await route.fetch(); await route.abort(); });
  await yuan.send(page, '响应丢了的一句');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '丢了响应也收到了' })).toBeVisible();
  await expect(banz(page).filter({ hasText: '响应丢了的一句' })).toHaveCount(1);
  await expect(unsent(page)).toHaveCount(0);
  expect(saved(yuan, '响应丢了的一句')).toBe(1);
});

test('元在输入：模型回之前有三点，回了就没了', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ delayMs: 3000, text: '慢慢想完了' });
  await yuan.send(page, '想一下再回');
  const typing = page.getByLabel(/在输入/);
  await expect(typing).toBeVisible();
  await shot(page, 'typing');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '慢慢想完了' })).toBeVisible({ timeout: 15000 });
  await expect(typing).toHaveCount(0);
});

test('两页各自发话：一页没发成的那句，另一页发成了也不会把它抹掉', async ({ page, yuan, context }) => {
  await yuan.open(page);
  const other = await context.newPage();
  await yuan.open(other);
  await blockPost(page);
  await yuan.send(page, '甲页没发成');
  const failed = (at: Page) => banz(at).filter({ hasText: '甲页没发成' }).getByRole('button', { name: '重发', exact: true });
  await expect(failed(page)).toBeVisible();
  await page.reload();
  await expect(failed(page)).toBeVisible();
  // 关掉甲页：它不会再把自己那句写回去了，乙页发话不能把它带走。
  await page.close();
  yuan.llm.plan.push({ text: '乙页的收到了' });
  await yuan.send(other, '乙页发成了');
  await expect(other.locator('article.msg-yuan').filter({ hasText: '乙页的收到了' })).toBeVisible();
  await other.reload();
  await expect(banz(other).filter({ hasText: '乙页发成了' })).toBeVisible();
  await expect(failed(other)).toBeVisible();
  expect(saved(yuan, '甲页没发成')).toBe(0);
});

test('升级前没发成的话还在，能重发出去', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.evaluate(() => localStorage.setItem('yuan.outbox', JSON.stringify([{ localId: 'old-1', text: '升级前没发成的', state: 'unconfirmed' }])));
  await page.reload();
  const item = banz(page).filter({ hasText: '升级前没发成的' });
  await expect(item.getByRole('button', { name: '重发', exact: true })).toBeVisible();
  await page.reload();
  await expect(item).toHaveCount(1);
  yuan.llm.plan.push({ text: '旧的也收到了' });
  await item.getByRole('button', { name: '重发', exact: true }).click();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '旧的也收到了' })).toBeVisible();
  await expect(item).toHaveCount(1);
  expect(saved(yuan, '升级前没发成的')).toBe(1);
});
