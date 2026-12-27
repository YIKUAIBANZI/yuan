import { test, expect, type Yuan } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';

/** 70 件几天前收下的任务，0 号最早：第一页只带最近的 50 件。 */
function seed(yuan: Yuan) {
  return Array.from({ length: 70 }, (_, n) => {
    const title = `旧账 ${String(n).padStart(2, '0')}`;
    const t = yuan.tickets.dispatch(`pages-${n}`, { title, goal: title, repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
    const a = present(yuan.tickets.latest(t.id));
    yuan.tickets.transition(a.id, 'starting'); yuan.tickets.transition(a.id, 'running'); yuan.tickets.transition(a.id, 'completed');
    yuan.tickets.setState(t.id, 'ended', 'done');
    const at = new Date(Date.now() - 5 * 86_400_000 + n * 60_000).toISOString();
    yuan.ledger.db.prepare('UPDATE tickets SET accepted_at=?,updated_at=? WHERE id=?').run(at, at, t.id);
    yuan.ledger.db.prepare('UPDATE worker_events SET at=? WHERE assignment_id=?').run(at, a.id);
    yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(t.id);
    return t.id;
  });
}

test('更早的任务：滚到底接着取，搜得到，直接打开也在', async ({ page, yuan }) => {
  const ids = seed(yuan); const oldest = present(ids[0]);
  // 汇报那句话点了旧任务的名，看板会按 id 单取；验翻页时先挡掉，免得和翻页抢着把旧票拿来。
  const byId = /\/api\/tasks\/tkt-[^/?]+$/;
  await page.route(byId, route => route.abort());
  const paged: string[] = [];
  page.on('request', request => { if (request.url().includes('/api/tasks?before=')) paged.push(request.url()); });
  await yuan.open(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.getByRole('button', { name: '全部', exact: true }).click();
  const ended = page.locator('[data-group="ended"]');
  await expect(ended.locator('h3 .ws-count')).toHaveText('50+');
  await ended.locator('h3 button').click();
  // 「已完成」收着时不往前取。
  await expect(ended.locator('[data-fold="settled"]')).toHaveAttribute('aria-expanded', 'false');
  expect(paged).toEqual([]);
  await ended.locator('[data-fold="settled"]').click();
  const row = page.locator(`[data-row-task="${oldest}"]`);
  await expect(row).toHaveCount(0);
  await page.locator('[data-older]').scrollIntoViewIfNeeded();
  await expect(ended.locator('h3 .ws-count')).toHaveText('70');
  await row.click();
  await expect(page.getByRole('button', { name: '返回任务列表' })).toBeVisible();
  await page.unroute(byId);
  // 停在详情页上刷新：第一页里没有它，单独取回来。
  await page.reload();
  await expect(page.locator('.ws-panel, .workspace').first()).toContainText('旧账 00');
});

test('左栏搜索能搜到第一页之外的任务', async ({ page, yuan }) => {
  seed(yuan); await yuan.open(page);
  await page.getByRole('searchbox', { name: '搜索' }).or(page.getByRole('combobox', { name: '搜索' })).fill('旧账 00');
  await expect(page.getByRole('option', { name: /旧账 00/ })).toBeVisible();
});
