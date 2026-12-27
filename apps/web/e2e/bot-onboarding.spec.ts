// 到岗和定时提议，照主人的手走一遍：建好切过去看它在跑、它先开口、卡上先跑一次再添加、资料里空的「定时」页。
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openConfig } from './shared.ts';

const SHOTS = join(homedir(), 'runs/yuan/b34/shots');
const NAME = '记账';

const side = (page: Page) => page.locator('nav.side');
const botRow = (page: Page) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: NAME });
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const card = (page: Page) => log(page).locator('article[data-routine]');
const said = (page: Page, text: string) => log(page).locator('article.msg-yuan').filter({ hasText: text });
const whoMain = (page: Page) => page.locator('button.who-main[aria-controls="workspace"]');
const schedCard = (page: Page) => page.locator('[data-page="bot-schedules"]');

const propose = { text: '', toolCalls: [{ name: 'propose_routine', arguments: { name: '每日对账', cron: '0 21 * * *', prompt: '把今天的账对一遍，交一份差额清单，写在回话里。' } }] };

async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
async function makeBot(page: Page) {
  await side(page).getByRole('button', { name: '旁聊', exact: true }).click({ button: 'right' });
  await page.locator('#side-plus-menu').getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const sheet = page.locator('#new-bot');
  await expect(sheet.locator('input[aria-label="名字"]')).toBeFocused();
  await sheet.locator('input[aria-label="名字"]').fill(NAME);
  await sheet.getByRole('button', { name: '创建', exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(botRow(page)).toHaveAttribute('aria-current', 'page');
}
/** 缩成手机宽再重开一次。右栏开合会记住，先在宽屏上收起，窄屏开出来才是手机上的样子。 */
async function narrow(page: Page) {
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(box(page)).toHaveAttribute('placeholder', `给${NAME}发消息`);
}
/** 建一个记账专岗，它到岗那一轮顺手提一条定时。 */
async function onboard(page: Page, yuan: Yuan) {
  yuan.llm.openers = true;
  yuan.llm.plan.push(propose, { text: '我先接每天的对账。' });
  await yuan.open(page);
  await makeBot(page);
  await expect(card(page)).toHaveAttribute('data-state', 'open');
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('建好切过去看得到它在跑，然后它先开口，末行的答案是钮', async ({ page, yuan }) => {
  yuan.llm.openers = true;
  yuan.llm.plan.push({ delayMs: 4000, text: '我猜你要我管账，从这个月的信用卡开始。对吗？\n[[对，就管账]] [[另有别的]]' });
  await yuan.open(page);
  await makeBot(page);
  await expect(log(page).getByLabel(/在输入/)).toBeVisible();
  await shot(page, '01-刚建好在跑');
  const first = said(page, '我猜你要我管账');
  await expect(first.getByRole('group', { name: '选一个回' }).getByRole('button')).toHaveText(['对，就管账', '另有别的']);
  await expect(log(page).getByLabel(/在输入/)).toHaveCount(0);
  await expect(log(page).locator('article.msg-yuan')).toHaveCount(1);
  await expect(log(page).locator('article.msg-banz')).toHaveCount(0);
  await shot(page, '02-它先开口');
});

test('定时卡：试运行，卡挪到新的那句下面少一个钮；添加后收成一行，点开是那条日程', async ({ page, yuan }) => {
  await onboard(page, yuan);
  await expect(card(page).getByRole('button')).toHaveText(['忽略', '试运行', '添加']);
  await expect(card(page)).toContainText('每天 21:00');
  await expect(card(page)).toContainText('把今天的账对一遍，交一份差额清单，写在回话里。');
  await shot(page, '03-提议卡');
  yuan.llm.plan.push({ text: '试跑结果：差额是零。' });
  await card(page).getByRole('button', { name: '试运行', exact: true }).click();
  await expect(said(page, '试跑结果')).toBeVisible();
  await expect(card(page)).toHaveCount(1);
  await expect(card(page).getByRole('button')).toHaveText(['忽略', '添加']);
  const top = async (at: Locator) => (await at.boundingBox())?.y ?? 0;
  await expect.poll(async () => await top(card(page)) - await top(said(page, '试跑结果'))).toBeGreaterThan(0);
  await shot(page, '04-先跑过一次');
  await card(page).getByRole('button', { name: '添加', exact: true }).click();
  await expect(card(page)).toHaveAttribute('data-state', 'added');
  const line = card(page).locator('[data-made="routine"] button');
  await expect(line).toContainText('每日对账');
  await expect(line).toContainText('每天 21:00');
  await shot(page, '05-加好了');
  // 刷新以后还是这一行。
  await page.reload();
  await botRow(page).click();
  await expect(card(page)).toHaveCount(1);
  await line.click();
  await expect(page.locator('#workspace .sched-bot')).toHaveAttribute('aria-label', NAME);
  await expect(page.locator('#workspace')).toContainText('每日对账');
});

test('定时卡点「不用」：收成一行灰字，没有日程', async ({ page, yuan }) => {
  await onboard(page, yuan);
  await card(page).getByRole('button', { name: '忽略', exact: true }).click();
  await expect(card(page)).toHaveAttribute('data-state', 'declined');
  await expect(card(page)).toContainText('已取消添加「每日对账」');
  await expect(card(page).getByRole('button')).toHaveCount(0);
  await whoMain(page).click();
  await openConfig(page);
  await expect(schedCard(page)).toContainText('暂无');
});

test('窄屏 390：三个钮都在屏里、点得中', async ({ page, yuan }) => {
  await onboard(page, yuan);
  await narrow(page);
  const buttons = card(page).getByRole('button');
  await buttons.last().scrollIntoViewIfNeeded();
  await shot(page, '06-窄屏');
  for (const button of await buttons.all()) {
    const b = await button.boundingBox() ?? { x: -1, width: 0 };
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(390);
    await button.click({ trial: true });
  }
});

test('资料里空的「定时」页：点「＋」输入框里起好头、接着打就行；框里已经有字不动它', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await whoMain(page).click();
  await openConfig(page);
  await expect(schedCard(page)).toContainText('暂无');
  await schedCard(page).click();
  const add = page.locator('#workspace').getByRole('button', { name: '新建定时', exact: true });
  await expect(page.locator('#workspace [data-group=own]')).toContainText('暂无');
  await add.click();
  await expect(box(page)).toHaveValue('帮我定时：');
  await expect(box(page)).toBeFocused();
  await page.keyboard.type('每晚对账');
  await expect(box(page)).toHaveValue('帮我定时：每晚对账');
  await shot(page, '07-定时起头');
  await box(page).fill('先别动这句');
  await add.click();
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue('先别动这句');
});

test('窄屏上在空的「定时」页点「＋」：右栏收起，回到它的对话，输入框起好头', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await narrow(page);
  await whoMain(page).click();
  await openConfig(page);
  await schedCard(page).click();
  const add = page.locator('#workspace').getByRole('button', { name: '新建定时', exact: true });
  await add.click();
  await expect(add).toBeHidden();
  await expect(box(page)).toHaveValue('帮我定时：');
  await expect(box(page)).toBeFocused();
});
