// 重复验收在聊天步骤条上画成什么样：普通样式的「已验收过」，不是红色的「失败」。
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixture.ts';
import { seedDoneTask } from './shared.ts';

const TITLE = '十月对账';
const SHOTS = process.env.STEP_SHOTS;
type Box = { x: number; y: number; width: number; height: number };

async function expectAlready(page: Page) {
  const steps = page.locator('.steps');
  await expect(steps).toHaveCount(1);
  await expect(steps.locator('.steps-line')).toHaveText('1 个任务已验收过');
  await expect(steps.locator('.steps-part[data-tone="bad"]')).toHaveCount(0);
  await expect(steps).not.toContainText('失败');
  await steps.locator('.steps-line').click();
  const step = steps.locator('.step');
  await expect(step).toHaveCount(1);
  await expect(step).toHaveAttribute('data-status', 'done');
  await expect(step.locator('.step-verb')).toHaveText('已验收过');
  await expect(step.locator('.step-arg')).toHaveText(TITLE);
  // 图标没有名字，只能认勾那一笔。
  await expect(step.locator('.step-icon path')).toHaveAttribute('d', 'M3.5 8.4 6.5 11.2 12.5 4.8');
  await expect(step.locator('.step-verb')).toBeVisible();
}

test('主人在任务列表点了验收又说「没问题」：步骤条写「已验收过」，不标失败，刷新仍在', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '对账做完了，你看看。' });
  const id = seedDoneTask(yuan, TITLE, []);
  await yuan.open(page);
  // 等元自己那轮汇报跑完，免得下面的剧本被它吃掉。
  await expect(page.getByRole('log').getByText('对账做完了，你看看。')).toBeVisible({ timeout: 20000 });
  await expect.poll(() => yuan.ledger.db.prepare("SELECT processed FROM inbound WHERE source='report'").all()).toEqual([{ processed: 1 }]);

  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.locator('#workspace .ws-tabs').getByRole('button', { name: '全部', exact: true }).click();
  const row = page.locator('#workspace li', { has: page.locator(`[data-row-task="${id}"]`) });
  const fold = page.locator('#workspace section[data-group=ended] > h3 button[aria-expanded]');
  // 换页走视图过渡，点完页签列表还是旧的；count() 不等人，先等折叠钮出来。
  await expect(fold).toBeVisible();
  if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
  await row.getByRole('button', { name: '标记为已完成', exact: true }).click();
  await expect.poll(() => (yuan.ledger.db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get(id) as { accepted_at: string | null }).accepted_at).not.toBeNull();

  yuan.llm.plan.push({ toolCalls: [{ name: 'accept_task', arguments: { ticket_id: id, asked: '没问题' } }], text: '' }, { text: '好，那就这样。' });
  await yuan.send(page, '没问题');
  const answer = page.getByRole('log').getByText('好，那就这样。');
  await expect(answer).toBeVisible({ timeout: 20000 });

  await expectAlready(page);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    // 等展开的过渡放完再截。
    await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity));
    const top = await page.locator('.steps').boundingBox() as Box;
    const bottom = await page.locator('article').filter({ hasText: '好，那就这样。' }).boundingBox() as Box;
    const x = Math.min(top.x, bottom.x) - 8; const y = top.y - 8;
    await page.screenshot({ path: join(SHOTS, '已验收过.png'), clip: { x, y, width: Math.max(top.x + top.width, bottom.x + bottom.width) + 8 - x, height: bottom.y + bottom.height + 8 - y } });
  }

  await page.reload();
  await expect(answer).toBeVisible({ timeout: 20000 });
  await expectAlready(page);
});
