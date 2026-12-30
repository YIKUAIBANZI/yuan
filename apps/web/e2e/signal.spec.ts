// 黄色角标跟着「待处理」清单走：清单有几件写几件，清单空了任务钮和「元」那行都不亮。
import type { Page } from '@playwright/test';
import { test, expect, type Yuan } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';
import { closeSettings } from './shared.ts';

const toggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const badge = (page: Page) => toggle(page).locator('.signal[data-tone=warn]');
const yuanBadge = (page: Page) => page.locator('nav.side button.side-yuan .signal[data-tone=warn]');
const group = (page: Page) => page.locator('#workspace section[data-group=waiting]');
async function openTasks(page: Page) {
  if (await toggle(page).getAttribute('aria-pressed') !== 'true') await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
}

test('渠道要扫码：角标加一、右栏多一行「待扫码」，点它落到设置里这个渠道；连上了减回去', async ({ page, yuan }) => {
  await yuan.open(page);
  await openTasks(page);
  // 夹具自带批准、问、提醒各一件。
  await expect(badge(page)).toHaveText('3');
  yuan.channels.weixin.setState({ state: 'needs_scan', qr: 'yuan-e2e-qr-payload' });
  await expect(badge(page)).toHaveText('4', { timeout: 15000 });
  await expect(yuanBadge(page)).toHaveText('4');
  await expect(group(page).locator('> h3 .ws-count')).toHaveText('4');
  const row = group(page).locator('button[data-row-channel=weixin]');
  await expect(row).toContainText('待扫码');
  await row.click();
  await expect(page.locator('#settings section[data-channel-page=weixin]')).toHaveAttribute('data-state', 'needs_scan');
  await closeSettings(page);

  yuan.channels.weixin.bindOwner('@banz');
  yuan.channels.weixin.setState({ state: 'connected' });
  await expect(badge(page)).toHaveText('3', { timeout: 15000 });
  await expect(row).toHaveCount(0);
});

test('待处理都办完了：任务钮、「元」那行、标题、右栏都不再提', async ({ page, yuan }) => {
  await yuan.open(page);
  await openTasks(page);
  // 先确认亮过，下面的「没有」才不是页面还没读到。
  await expect(badge(page)).toHaveText('3');
  await expect(yuanBadge(page)).toHaveText('3');
  await expect(group(page)).toBeVisible();

  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  // 直接改账不推送，断一下线让看板重取。
  yuan.proxy.cut(); yuan.proxy.restore();

  await expect(badge(page)).toHaveCount(0, { timeout: 20000 });
  await expect(yuanBadge(page)).toHaveCount(0);
  await expect(page).not.toHaveTitle(/待处理|待批准|待确认/);
  await expect(group(page)).toHaveCount(0);
});

/** 做完、等标记完成的一件；age 是几天前做完的。 */
function delivered(yuan: Yuan, title: string, age = 0) {
  const t = yuan.tickets.dispatch(`signal-${title}`, { title, goal: title, repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  const a = present(yuan.tickets.latest(t.id));
  for (const to of ['starting', 'running', 'completed'] as const) yuan.tickets.transition(a.id, to);
  yuan.tickets.event(a.id, 'stop', { status: 'completed', reason: 'end_turn' });
  yuan.tickets.setState(t.id, 'ended', 'done');
  const at = new Date(Date.now() - age * 86400_000).toISOString();
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE json_extract(payload,'$.ticketId')=?").run(t.id);
  yuan.ledger.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(at, t.id);
  yuan.ledger.db.prepare('UPDATE worker_events SET at=? WHERE assignment_id=?').run(at, a.id);
  yuan.ledger.db.prepare('UPDATE assignments SET ended_at=? WHERE id=?').run(at, a.id);
  return t.id;
}

test('新进展的点：点开一件、标记完成一件都少一件；剩下那件是前几天的，「全部」页签带点；看完就灭', async ({ page, yuan }) => {
  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  const [opened, marked, old] = [delivered(yuan, '点开的'), delivered(yuan, '标完成的'), delivered(yuan, '前几天的', 3)];
  await yuan.open(page);
  await openTasks(page);
  const dot = toggle(page).locator('.signal');
  const row = (id: string) => page.locator(`#workspace [data-row-task="${id}"]`);
  await expect(dot).not.toHaveAttribute('data-tone', 'warn');
  await expect(toggle(page)).toHaveAttribute('title', /3 件有新进展/);
  await expect(page.locator('nav.side button.side-yuan')).toHaveAttribute('title', '3 件有新进展');

  await row(opened).click();
  await expect(toggle(page)).toHaveAttribute('title', /2 件有新进展/);
  await page.getByRole('button', { name: '返回任务列表' }).click();
  await page.locator(`[data-panel-item="task:${marked}"]`).getByRole('button', { name: '标记为已完成', exact: true }).click();
  await expect(toggle(page)).toHaveAttribute('title', /1 件有新进展/);

  const all = page.locator('#workspace .ws-tabs [data-key=all]');
  await expect(all).toHaveAttribute('data-dot', '');
  await all.click();
  await page.locator('#workspace [data-group=ended] > h3 button').click();
  await row(old).click();
  await expect(dot).toHaveCount(0);
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('title', '任务（⌘\\）');
});

test('有事等你又有新进展：画件数，停上去两样都说', async ({ page, yuan }) => {
  delivered(yuan, '刚交的');
  await yuan.open(page);
  await openTasks(page);
  await expect(badge(page)).toHaveText('3');
  await expect(toggle(page)).toHaveAttribute('title', /3 件待处理 · 1 件有新进展/);
});
