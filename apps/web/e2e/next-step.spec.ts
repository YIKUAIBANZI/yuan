// 出了岔子以后能直接点下一步：告警卡重试、失败气泡去配模型；等得久了头像下写在等哪一家。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { closeSettings, sectionOf } from './shared.ts';
import { addApproval } from '../../core/src/ledger/inbox.ts';
import { present } from '../../core/test/helpers.ts';

const NOW = () => new Date().toISOString();
/** 一张外部动作试完次数的告警卡：补给工人的话没转过去。 */
function seedFailed(yuan: Yuan, ticket: string) {
  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  yuan.ledger.db.prepare("INSERT INTO effects (id,op_id,kind,payload,status,attempts,result) VALUES ('eff-e2e','eff-e2e','notify',?,'failed',5,'boom')").run(JSON.stringify({ ticketId: ticket }));
  yuan.ledger.db.prepare("INSERT INTO inbox_items VALUES('e2e-retry','alert','eff-e2e',?,'open',?)").run(JSON.stringify({ text: '发告警通知没成功，已尝试 5 次：boom' }), NOW());
}
const card = (page: Page) => page.locator('.waiting-card');

test('告警卡能重试：和「已处理」并排，点了卡收走、动作重新排队；晚了一步就换成现在的样子', async ({ page, yuan }) => {
  await yuan.open(page);
  const ticket = await yuan.dispatch(page);
  seedFailed(yuan, ticket);
  await page.reload();
  const retry = card(page).getByRole('button', { name: '重试', exact: true });
  await expect(retry).toHaveClass(/btn-primary/);
  await expect(card(page).getByRole('button', { name: '已处理', exact: true })).not.toHaveClass(/btn-primary/);
  // 别处已经做完了：core 回 409，卡重读一遍，不再给重试。按下去之前卡先不许自己刷新，不然按钮抢先没了。
  let held = true;
  await page.route(url => url.pathname === '/api/inbox', route => held ? route.abort() : route.continue());
  await page.route('**/api/inbox/e2e-retry/retry', route => { held = false; return route.continue(); });
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE id='eff-e2e'").run();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(card(page).getByRole('button', { name: '已处理', exact: true })).toBeVisible();
  yuan.ledger.db.prepare("UPDATE effects SET status='failed' WHERE id='eff-e2e'").run();
  await page.reload();
  await retry.click();
  await expect(card(page)).toHaveCount(0);
  expect(yuan.ledger.db.prepare("SELECT status FROM inbox_items WHERE id='e2e-retry'").get()).toEqual({ status: 'resolved' });
});

test('临时权限卡长过卡高：批准、拒绝钉在卡底，底下不露正文', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1200, height: 640 });
  await yuan.open(page);
  const ticket = await yuan.dispatch(page);
  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  addApproval(yuan.ledger, ticket, 'task_grant', { action: 'task_grant', assignment_id: present(yuan.tickets.latest(ticket)).id, grant: { can: 'login', app: 'claude' }, scope: 'once', why: '理由写得很长。'.repeat(60), targets: ['Claude Code'], text: '在命令里用你的登录：Claude Code（仅本单一次）' });
  await page.reload();
  await expect(card(page).getByRole('button', { name: '批准', exact: true })).toBeInViewport();
  const seen = await card(page).evaluate(el => {
    const box = el.getBoundingClientRect(); const acts = el.querySelector('.card-actions');
    // 按钮那一条往下到卡底，每一行像素最上面的都得是它自己。
    const below = []; for (let y = box.bottom - 2; y > (acts?.getBoundingClientRect().top ?? 0) + 2; y -= 2) below.push(!!document.elementFromPoint(box.left + box.width / 2, y)?.closest('.card-actions'));
    return { scrolls: el.scrollHeight > el.clientHeight, covered: below.length > 10 && below.every(Boolean) };
  });
  expect(seen).toEqual({ scrolls: true, covered: true });
});

test.describe('没配模型', () => {
  test.use({ fresh: true });
  test('失败的那句下面直接去模型页；配好以后元接着回，失败提示不留', async ({ page, yuan }) => {
    await yuan.open(page);
    await page.locator('.welcome').getByRole('button', { name: '继续', exact: true }).click();
    await page.locator('.welcome').getByRole('button', { name: '跳过', exact: true }).click();
    await page.locator('.setup-hint').click();
    await expect(sectionOf(page, 'models')).toBeVisible();
    await closeSettings(page);
    await yuan.send(page, '在吗');
    const go = page.locator('.chat-failure').getByRole('button', { name: '配置模型', exact: true });
    await expect(go).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.setup-hint')).toHaveCount(0);
    await go.click();
    await expect(sectionOf(page, 'models')).toBeVisible();
    yuan.llm.plan.push({ text: 'ok' }, { text: '在的，接着说' });
    await page.evaluate(url => fetch('/api/brain/models', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api: 'openai-completions', url, full_url: false, model: 'm', label: '', max_tokens: 4000, key: 'fake-e2e-key' }) }), `${yuan.llm.baseUrl}/v1`);
    await closeSettings(page);
    await expect(page.locator('article.msg-yuan').filter({ hasText: '在的，接着说' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.chat-failure')).toHaveCount(0);
    await expect(page.locator('.setup-hint')).toHaveCount(0);
  });
});

test('等模型超过两秒，头像下写在等哪一家；很快就回的不换字', async ({ page, yuan }) => {
  await yuan.open(page);
  const line = page.locator('.who-status');
  await page.evaluate(() => {
    const seen: string[] = []; (window as unknown as { seen: string[] }).seen = seen;
    new MutationObserver(() => seen.push(document.querySelector('.who-status')?.textContent ?? '')).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  yuan.llm.plan.push({ text: '快回' });
  await yuan.send(page, '快');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '快回' })).toBeVisible({ timeout: 20_000 });
  expect((await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).filter(t => t.startsWith('等 '))).toEqual([]);
  yuan.llm.plan.push({ text: '慢回', delayMs: 6000 });
  await yuan.send(page, '慢');
  await expect(line).toHaveText('等 DeepSeek', { timeout: 6000 });
  await expect(page.locator('article.msg-yuan').filter({ hasText: '慢回' })).toBeVisible({ timeout: 20_000 });
  await expect(line).not.toContainText('等 DeepSeek');
});
