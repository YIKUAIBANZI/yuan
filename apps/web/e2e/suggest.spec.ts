// 任务面板「今天」页底下的「推荐」一组（B29）：造账本里的 live 推荐，看板上点了去做、点了不要、被换一批。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { liveSuggestions, replaceSuggestions } from '../../core/src/suggest/store.ts';

type S = { title: string; why: string; ask: string };
const BATCH: [S, S, S] = [
  { title: '把周报发出去', why: '周三说过周五前要发', ask: '帮我把周报整理好发给组长' },
  { title: '订回家的车票', why: '你提过春节要回家', ask: '帮我查一下春节回家的车票' },
  { title: '续一下域名', why: '上周提过快到期了', ask: '帮我看看域名什么时候到期' },
];
const NEXT: [S, S] = [
  { title: '收拾书桌', why: '周末说要整理', ask: '提醒我周末收拾书桌' },
  { title: '预约体检', why: '年底前要做', ask: '帮我预约体检' },
];

const panelOf = (page: Page) => page.locator('#workspace section[data-group="suggest"]');
const rowOf = (page: Page, title: string) => panelOf(page).locator('button[data-row-suggest]').filter({ hasText: title });
const dropOf = (page: Page, title: string) => panelOf(page).locator('li').filter({ hasText: title }).locator('button[data-suggest-drop]');
const mine = (page: Page) => page.locator('article.msg-banz');
const side = (page: Page) => page.locator('nav.side');

async function openToday(page: Page) {
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const tab = page.locator('#workspace .ws-tabs').getByRole('button', { name: '今天', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
}
async function openWith(page: Page, yuan: Yuan, items: readonly S[] = BATCH) {
  replaceSuggestions(yuan.ledger, items, new Date());
  await yuan.open(page);
  await openToday(page);
  await expect(panelOf(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 900 } });

test('8 三条 live 推荐：今天页最下面是「推荐」，三条按顺序', async ({ page, yuan }) => {
  await openWith(page, yuan);
  const groups = page.locator('#workspace section[data-group]');
  await expect(groups.last()).toHaveAttribute('data-group', 'suggest');
  await expect(panelOf(page).locator('h3')).toHaveText('推荐3');
  await expect(panelOf(page).locator('h3 button')).toHaveAttribute('aria-expanded', 'true');
  const rows = panelOf(page).locator('button[data-row-suggest]');
  await expect(rows).toHaveCount(3);
  for (const [i, s] of BATCH.entries()) {
    await expect(rows.nth(i)).toContainText(s.title);
    await expect(rows.nth(i)).toContainText(s.why);
  }
});

test('9 点第一条：从面板消失，对话里多一条主人的话，文字就是 ask 原文；刷新不回来', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '好的，周报我来弄。' });
  await openWith(page, yuan);
  await rowOf(page, BATCH[0].title).click();
  await expect(rowOf(page, BATCH[0].title)).toHaveCount(0);
  const bubble = mine(page).filter({ has: page.locator('[data-message-text]', { hasText: new RegExp(`^${BATCH[0].ask}$`) }) });
  await expect(bubble).toHaveCount(1, { timeout: 15000 });
  await expect(mine(page).last().locator('[data-message-text]')).toHaveText(BATCH[0].ask);
  await expect(page.getByRole('log', { name: '对话' })).not.toContainText('关于');
  await page.reload();
  await openToday(page);
  await expect(panelOf(page).locator('button[data-row-suggest]')).toHaveCount(2);
  await expect(rowOf(page, BATCH[0].title)).toHaveCount(0);
  expect(liveSuggestions(yuan.ledger).map(s => s.title)).toEqual([BATCH[1].title, BATCH[2].title]);
});

test('10 点第二条的小叉：消失，对话里不多主人的话；刷新不回来', async ({ page, yuan }) => {
  await openWith(page, yuan);
  const before = await mine(page).count();
  await rowOf(page, BATCH[1].title).hover();
  await dropOf(page, BATCH[1].title).click();
  await expect(rowOf(page, BATCH[1].title)).toHaveCount(0);
  await expect(panelOf(page).locator('button[data-row-suggest]')).toHaveCount(2);
  await page.waitForTimeout(500);
  expect(await mine(page).count()).toBe(before);
  await page.reload();
  await openToday(page);
  await expect(panelOf(page).locator('button[data-row-suggest]')).toHaveCount(2);
  await expect(rowOf(page, BATCH[1].title)).toHaveCount(0);
});

test('11 停在旁聊里点一条：切回元的主线，话发在主线里', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '好的。' });
  await openWith(page, yuan);
  await side(page).getByRole('button', { name: '旁聊', exact: true }).click();
  const sub = side(page).locator('ul.side-subs button.side-row').first();
  await expect(sub).toHaveAttribute('aria-current', 'page');
  await rowOf(page, BATCH[0].title).click();
  await expect(side(page).locator('button.side-yuan')).toHaveAttribute('aria-current', 'page');
  await expect(mine(page).filter({ hasText: BATCH[0].ask })).toHaveCount(1, { timeout: 15000 });
});

test('12 看板开着时 core 换了一批：面板不刷新就换成新的一批', async ({ page, yuan }) => {
  await openWith(page, yuan);
  // 推送只有 take / drop 会发：先塞一条垫底的，换批后把它丢掉，core 推出换完之后的整组。
  replaceSuggestions(yuan.ledger, [...NEXT, { title: '垫底', why: '垫底', ask: '垫底' }], new Date());
  const filler = liveSuggestions(yuan.ledger).find(s => s.title === '垫底')?.id;
  const status = await page.evaluate(async id => (await fetch(`/api/suggestions/${id}/drop`, { method: 'POST', headers: { 'Content-Type': 'application/json' } })).status, filler);
  expect(status).toBe(200);
  const rows = panelOf(page).locator('button[data-row-suggest]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(NEXT[0].title);
  await expect(rows.nth(1)).toContainText(NEXT[1].title);
  await expect(rowOf(page, BATCH[0].title)).toHaveCount(0);
  // 整组换成空的：这一组连标题一起消失。
  const last = liveSuggestions(yuan.ledger).map(s => s.id);
  for (const id of last) await page.evaluate(async i => { await fetch(`/api/suggestions/${i}/drop`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }); }, id);
  await expect(panelOf(page)).toHaveCount(0);
});

test('13 小叉平时看不见，鼠标移到那一行或键盘走到那一行里就看得见', async ({ page, yuan }) => {
  await openWith(page, yuan);
  const x = dropOf(page, BATCH[0].title);
  const opacity = () => x.evaluate(el => getComputedStyle(el).opacity);
  await page.mouse.move(5, 5);
  await expect.poll(opacity).toBe('0');
  await rowOf(page, BATCH[0].title).hover();
  await expect.poll(opacity).toBe('1');
  await page.mouse.move(5, 5);
  await expect.poll(opacity).toBe('0');
  await rowOf(page, BATCH[0].title).focus();
  await page.keyboard.press('Tab');
  await expect(x).toBeFocused();
  await expect.poll(opacity).toBe('1');
  // 走到别的一行，上一行的小叉又收回去。
  await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
  await expect.poll(opacity).toBe('0');
});
