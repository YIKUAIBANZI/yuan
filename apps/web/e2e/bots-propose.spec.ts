// 元提议建 bot（q572）：话下面一张卡，点「创建」才建、点「不用」不建，主人直接说「建吧」卡跟着变。真 core + 假模型。
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const SHOTS = join(homedir(), 'runs/yuan/1204-bots/shots');

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const botRow = (page: Page, name: string) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: name });
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const card = (page: Page, state?: string) => log(page).locator(`article.bot-proposal${state ? `[data-state="${state}"]` : ''}`);
const NAME = '研究员';
const ROLE = '查资料，写成一页小结';
const SKILL = '多步派工';

const propose = (name = NAME) => [
  { toolCalls: [{ name: 'propose_bot', arguments: { name, role: ROLE, skills: [SKILL], reason: '主人常让我查资料写小结' } }] },
  { text: '这类活你常交给我，设个专岗来接比较顺。' },
];

async function shot(page: Page, name: string, scheme: 'light' | 'dark' = 'light') {
  mkdirSync(SHOTS, { recursive: true });
  await page.emulateMedia({ colorScheme: scheme });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}${scheme === 'dark' ? '-暗' : ''}.png`) });
  await page.emulateMedia({ colorScheme: 'light' });
}
async function ask(page: Page, yuan: Yuan, name = NAME) {
  yuan.llm.plan.push(...propose(name));
  await yuan.send(page, '我最近老在查资料');
  await expect(log(page)).toContainText('设个专岗来接');
  await expect(card(page, 'open')).toHaveCount(1);
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('1 提议 → 创建：卡上有名字、负责什么、技能；点了左栏多一行，人留在主对话，卡收成一行，点它去 bot 的对话；刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await ask(page, yuan);
  const c = card(page, 'open');
  await expect(c.getByRole('heading', { name: NAME })).toBeVisible();
  await expect(c).toContainText(ROLE);
  await expect(c.locator('.bot-proposal-skills li')).toHaveText([SKILL]);
  await expect(c.getByRole('button')).toHaveText(['忽略', '创建']);
  await expect(botRow(page, NAME)).toHaveCount(0);
  await shot(page, '27-提议卡');
  await shot(page, '27-提议卡', 'dark');
  await c.getByRole('button', { name: '创建', exact: true }).click();
  const done = card(page, 'created');
  await expect(done).toHaveCount(1);
  await expect(botRow(page, NAME)).toHaveCount(1);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(botRow(page, NAME)).not.toHaveAttribute('aria-current', 'page');
  await expect(box(page)).toHaveAttribute('placeholder', /写给元|给元/);
  await expect(done.getByRole('button')).toHaveCount(1);
  await shot(page, '28-点了创建');
  await shot(page, '28-点了创建', 'dark');
  await done.getByRole('button').click();
  await expect(botRow(page, NAME)).toHaveAttribute('aria-current', 'page');
  await expect(box(page)).toHaveAttribute('placeholder', `给${NAME}发消息`);
  await shot(page, '29-去了它的对话');
  await yuanRow(page).click();
  await page.reload();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(card(page, 'created')).toHaveCount(1);
  await expect(card(page, 'open')).toHaveCount(0);
  await expect(botRow(page, NAME)).toHaveCount(1);
});

test('2 提议 → 不用：卡收成灰字「已取消创建「名字」」，左栏没有；刷新还是', async ({ page, yuan }) => {
  await yuan.open(page);
  await ask(page, yuan);
  await card(page, 'open').getByRole('button', { name: '忽略', exact: true }).click();
  const c = card(page, 'declined');
  await expect(c).toHaveCount(1);
  await expect(c).toContainText(NAME);
  await expect(c.getByRole('button')).toHaveCount(0);
  await expect(botRow(page, NAME)).toHaveCount(0);
  await shot(page, '30-点了不用');
  await page.reload();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(card(page, 'declined')).toContainText(NAME);
  await expect(botRow(page, NAME)).toHaveCount(0);
});

// propose_bot 在同名在岗时 core 就拒了，卡出不来；所以先提议，再把另一个 bot 改成同名，点「创建」时撞上。
test('3 点「创建」时已有同名在岗的：卡上说一句、不建，卡还开着', async ({ page, yuan }) => {
  await yuan.open(page);
  await ask(page, yuan);
  await side(page).getByRole('button', { name: '旁聊', exact: true }).click({ button: 'right' });
  await page.locator('#side-plus-menu').getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const form = page.locator('#new-bot');
  // 卡开出来后下一帧才把焦点落到名字上：等它落定再打字，不然后面那格的字会被抢进名字里。
  await expect(form.locator('input[aria-label="名字"]')).toBeFocused();
  await form.locator('input[aria-label="名字"]').fill('助手');
  await form.getByRole('button', { name: '创建', exact: true }).click();
  await expect(form).toBeHidden();
  await page.locator('button.who-main[aria-controls="workspace"]').click();
  const rename = page.getByLabel('助手的资料', { exact: true }).locator('input[aria-label="名字"]');
  await rename.fill(NAME);
  await rename.press('Enter');
  await expect(botRow(page, NAME)).toHaveCount(1);
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  const c = card(page, 'open');
  await c.getByRole('button', { name: '创建', exact: true }).click();
  await expect(c.getByRole('alert')).toBeVisible();
  await expect(c.getByRole('alert')).toContainText(NAME);
  await expect(c).toHaveAttribute('data-state', 'open');
  await expect(botRow(page, NAME)).toHaveCount(1);
  await expect(c.getByRole('button', { name: '创建', exact: true })).toBeEnabled();
  await shot(page, '31-重名');
});

test('4 元提议后主人直接说「建吧」：元调 create_bot 同名，卡跟着变成已创建，左栏多一行', async ({ page, yuan }) => {
  await yuan.open(page);
  await ask(page, yuan);
  yuan.llm.plan.push(
    { toolCalls: [{ name: 'create_bot', arguments: { name: NAME, role: ROLE, skills: [SKILL] } }] },
    { text: '好，建了。' },
  );
  await yuan.send(page, '建吧');
  await expect(log(page)).toContainText('好，建了。');
  await expect(card(page, 'created')).toHaveCount(1);
  await expect(card(page, 'open')).toHaveCount(0);
  await expect(botRow(page, NAME)).toHaveCount(1);
  await shot(page, '32-说建吧之后');
});
