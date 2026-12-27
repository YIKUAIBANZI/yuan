import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const SAID = '我下下个月要去韩国玩给我规划一下';
const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
async function openTasks(page: Page) {
  await settle(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}
const waitRow = (page: Page) => page.locator('#workspace [data-wait]');
async function askAndWait(page: Page, yuan: Yuan) {
  yuan.llm.plan.push(
    { text: '可以排。先要你定几样：从哪出发、几号走、几个人、预算多少。', toolCalls: [{ name: 'wait_owner', arguments: { about: '韩国行程规划', missing: '出发城市、出发日期、几个人、预算', due: '2027-01-01' } }] },
    { text: '你回我就开排。' },
  );
  await yuan.open(page);
  await yuan.send(page, SAID);
  await openTasks(page);
  await expect(waitRow(page)).toHaveCount(1, { timeout: 20000 });
  return waitRow(page);
}

test('元问了没回：等你里多出这件事，主人聊别的它还在', async ({ page, yuan }) => {
  const row = await askAndWait(page, yuan);
  await expect(row.locator('.task-card-title')).toHaveText('韩国行程规划');
  await expect(row.locator('.task-card-sub')).toHaveText('出发城市、出发日期、几个人、预算 · 01-01 前');
  yuan.llm.plan.push({ text: '吃面。' });
  await yuan.send(page, '今天中午吃什么好');
  await expect(page.locator('[data-message-text]').filter({ hasText: '吃面。' })).toBeVisible({ timeout: 20000 });
  await expect(waitRow(page)).toHaveCount(1);
  await expect(waitRow(page).locator('.task-card-title')).toHaveText('韩国行程规划');
});

test('点「去回话」：对话区回到主人当时那句话', async ({ page, yuan }) => {
  const row = await askAndWait(page, yuan);
  for (let i = 0; i < 6; i++) {
    yuan.llm.plan.push({ text: `闲聊回复${i}：${'好'.repeat(120)}` });
    await yuan.send(page, `闲聊${i}`);
    await expect(page.locator('[data-message-text]').filter({ hasText: `闲聊回复${i}` })).toBeVisible({ timeout: 20000 });
  }
  const eventId = (await yuan.ledger.db.prepare('SELECT inbound_id AS id FROM waits').get() as { id: string }).id;
  const said = page.locator(`#message-${eventId}`);
  await expect(said).not.toBeInViewport();
  await row.getByRole('button', { name: '回复', exact: true }).click();
  await expect(said).toBeInViewport({ timeout: 10000 });
});

test('不做了：这一行消失，事和等待都收掉，记一条取消', async ({ page, yuan }) => {
  const row = await askAndWait(page, yuan);
  await row.getByRole('button', { name: '取消事项', exact: true }).click();
  await expect(waitRow(page)).toHaveCount(0);
  const w = yuan.ledger.db.prepare('SELECT id,status,episode_id FROM waits').get() as { id: string; status: string; episode_id: string };
  expect(w.status).toBe('dropped');
  expect((yuan.ledger.db.prepare('SELECT status FROM episodes WHERE id=?').get(w.episode_id) as { status: string }).status).toBe('abandoned');
  expect(yuan.ledger.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE target_kind='wait' AND target_id=? AND signal='cancel'").get(w.id)).toEqual({ n: 1 });
});

test('先放着：这一行消失，等待还开着但有了到期时间，记一条先放着', async ({ page, yuan }) => {
  const row = await askAndWait(page, yuan);
  await row.getByRole('button', { name: '稍后处理', exact: true }).click();
  await expect(waitRow(page)).toHaveCount(0);
  const w = yuan.ledger.db.prepare('SELECT id,status,snooze_until FROM waits').get() as { id: string; status: string; snooze_until: string | null };
  expect(w.status).toBe('open');
  expect(w.snooze_until).toBeTruthy();
  expect(yuan.ledger.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE target_kind='wait' AND target_id=? AND signal='defer'").get(w.id)).toEqual({ n: 1 });
});

for (const [verb, label] of [['取消事项', '已取消撤销'], ['稍后处理', '已移至稍后撤销']] as const) {
  test(`点了「${verb}」原位留一行撤销：点撤销卡就回来，不点八秒后收走`, async ({ page, yuan }) => {
    const row = await askAndWait(page, yuan);
    const group = page.locator('#workspace section[data-group=waiting]');
    const undo = group.locator('.panel-pending-drop').filter({ hasText: label });
    await row.getByRole('button', { name: verb, exact: true }).click();
    await expect(waitRow(page)).toHaveCount(0);
    await expect(undo).toHaveText(label);
    await undo.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(waitRow(page).locator('.task-card-title')).toHaveText('韩国行程规划');
    await expect(undo).toHaveCount(0);
    expect(yuan.ledger.db.prepare('SELECT status,snooze_until FROM waits').get()).toEqual({ status: 'open', snooze_until: null });
    await waitRow(page).getByRole('button', { name: verb, exact: true }).click();
    await expect(undo).toBeVisible();
    await expect(undo).toHaveCount(0, { timeout: 12_000 });
  });
}
