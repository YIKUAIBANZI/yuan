// 任务栏底下的「添加任务」、主线里的任务卡、「去回话」挂回复（TECH C7）。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
async function openTasks(page: Page) {
  await settle(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}
const convRow = (page: Page) => page.locator('#workspace [data-row-conv]');
/** 一行带勾选框的任务：勾选框和那一行并排在同一个 li 里。 */
const pairOf = (page: Page) => page.locator('#workspace li').filter({ has: page.locator('[data-row-conv]') });
const taskCard = (page: Page) => page.locator('[role=log] [data-task-conv]');
const owner = (page: Page) => page.locator('[role=log] article.msg-banz');

const TASK = '订下周去上海的高铁票';
const DONE = '票订好了，G7 次，周二早上八点。';

/** 在任务栏加一件事，等它出现成一行；元回一句后这行进「等你」。 */
async function addTask(page: Page, yuan: Parameters<Parameters<typeof test>[2]>[0]['yuan']) {
  await yuan.open(page);
  await openTasks(page);
  yuan.llm.plan.push({ text: DONE });
  const input = page.getByRole('textbox', { name: '添加任务', exact: true });
  await input.fill(TASK);
  await input.press('Enter');
  await expect(convRow(page)).toHaveCount(1, { timeout: 20000 });
}

test('任务栏添加任务：出一行，人留在主线，元回完后这行在「等你」，主线里有任务卡，点卡切到那件事', async ({ page, yuan }) => {
  const mainOwners = await (async () => { await yuan.open(page); return owner(page).count(); })();
  await addTask(page, yuan);
  await expect(page.getByRole('textbox', { name: '添加任务', exact: true })).toHaveValue('');
  await expect(owner(page)).toHaveCount(mainOwners);
  await expect(page.locator('[data-message-text]').filter({ hasText: TASK })).toHaveCount(0);

  const row = pairOf(page);
  await expect(row.getByRole('button', { name: '标记为已完成', exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.locator('#workspace .ws-group-title').filter({ hasText: '待处理' })).toBeVisible();
  await expect(page.locator('#workspace .ws-group-title').filter({ hasText: '进行中' })).toHaveCount(0);
  await expect(taskCard(page)).toHaveCount(1);
  await expect(taskCard(page)).toContainText(TASK);

  await taskCard(page).click();
  await expect(page.locator('[data-message-text]').filter({ hasText: TASK })).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-message-text]').filter({ hasText: DONE })).toBeVisible({ timeout: 20000 });
});

test('点「标记为已完成」：这一行消失，主线里出一张做完的任务卡', async ({ page, yuan }) => {
  await addTask(page, yuan);
  await pairOf(page).getByRole('button', { name: '标记为已完成', exact: true }).click({ timeout: 20000 });
  await expect(convRow(page)).toHaveCount(0);
  const card = page.locator('[role=log] [data-side-task]');
  await expect(card).toHaveCount(1, { timeout: 15000 });
  await expect(card).toContainText(TASK);
  await expect(card).toContainText('已交付');
});

test('元问了没回：点「去回话」，输入框上挂着元问的那句', async ({ page, yuan }) => {
  const ask = '可以排。先要你定几样：从哪出发、几号走、几个人、预算多少。';
  yuan.llm.plan.push(
    { text: ask, toolCalls: [{ name: 'wait_owner', arguments: { about: '韩国行程规划', missing: '出发城市、出发日期、几个人、预算', due: '2027-01-01' } }] },
    { text: '你回我就开排。' },
  );
  await yuan.open(page);
  await yuan.send(page, '我下下个月要去韩国玩给我规划一下');
  await openTasks(page);
  const wait = page.locator('#workspace [data-wait]');
  await expect(wait).toHaveCount(1, { timeout: 20000 });
  await wait.getByRole('button', { name: '回复', exact: true }).click();
  const reply = page.locator('form.composer .composer-reply');
  await expect(reply).toBeVisible({ timeout: 10000 });
  await expect(reply).toContainText('可以排');
});
