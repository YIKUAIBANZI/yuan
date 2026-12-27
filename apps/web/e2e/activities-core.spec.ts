// 活动日志接真 core：点头像看做过的事，写「哪里不对」、按 👎；bot 做的只在它自己名下。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const panel = (page: Page) => page.locator('#workspace');
const whoMain = (page: Page) => page.locator('button.who-main[aria-controls="workspace"]');
const rows = (page: Page) => panel(page).locator('[data-row-run]');

test('说一句派活，活动里看得到、点得开，批注和 👎 刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await whoMain(page).click();
  await expect(panel(page).getByText('暂无活动')).toBeVisible();
  const task = await yuan.dispatch(page, '整理发票');
  await expect(rows(page)).toHaveCount(1);
  // 没模型写标题：写派出去的任务名，不是那句原话。
  await expect(rows(page)).toContainText('派出去：整理发票');
  await expect(rows(page)).not.toContainText('派任务 整理发票');

  await rows(page).click();
  const round = panel(page).locator('.run-round').first();
  await expect(round).toContainText('派任务 整理发票');
  const step = round.locator('li.step').filter({ has: page.locator('.step-arg', { hasText: '整理发票' }) });
  await expect(step.locator('.step-verb')).toHaveText('派');
  await expect(panel(page).getByRole('region', { name: '派出的任务' }).locator(`[data-row-task="${task}"]`)).toContainText('整理发票');

  await panel(page).getByRole('textbox', { name: '补充反馈' }).fill('派错人了');
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('status', { name: '保存状态' })).toHaveText('已保存');
  const bad = panel(page).getByRole('button', { name: '不好', exact: true });
  await bad.click();
  await expect(bad).toHaveAttribute('aria-pressed', 'true');
  await panel(page).getByRole('button', { name: '返回活动' }).click();
  await expect(rows(page).getByRole('img', { name: '标过' })).toBeVisible();

  await page.reload();
  await expect(rows(page).getByRole('img', { name: '标过' })).toBeVisible();
  await rows(page).click();
  await expect(panel(page).getByRole('textbox', { name: '补充反馈' })).toHaveValue('派错人了');
  await expect(bad).toHaveAttribute('aria-pressed', 'true');
});

test('bot 做过的事只在它的活动里，元那边没有', async ({ page, yuan }) => {
  await yuan.open(page);
  const bot = await page.evaluate(async () => {
    const made = await fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '记账', role: '帮主人记账。' }) });
    return await made.json() as { conv: string };
  });
  const row = page.locator(`nav.side button.side-row[data-conv="${bot.conv}"]`);
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'page');
  // 到岗那一轮过去了再排剧本，免得被它吃掉。
  await expect.poll(() => yuan.ledger.db.prepare("SELECT COUNT(*) FROM inbound WHERE source='opener' AND processed=0").pluck().get()).toBe(0);
  yuan.llm.plan.push({ text: '', toolCalls: [{ name: 'bash', arguments: { command: 'echo ok' } }] }, { text: '账对好了' });
  await page.locator('form.composer textarea').fill('对一下十一月的账');
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByRole('log', { name: '对话' }).getByText('账对好了')).toBeVisible();

  await whoMain(page).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('运行了 1 条命令');
  await expect(rows(page)).not.toContainText('对一下十一月的账');

  await page.locator('nav.side button.side-yuan').click();
  if (await whoMain(page).getAttribute('aria-pressed') !== 'true') await whoMain(page).click();
  await expect(panel(page).getByText('暂无活动')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});
