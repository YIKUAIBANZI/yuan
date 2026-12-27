// 定时页「元自带」里的「主动」：每小时看一眼的开关、最近几次、现在看一眼、跟元说。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

test.use({ viewport: { width: 1440, height: 900 } });

const ws = (page: Page) => page.locator('#workspace');
const pulseRow = (page: Page) => ws(page).locator('button[data-pulse]');
const detail = (page: Page) => page.locator('section.pulse-detail[aria-label="主动"]');
const runRow = (page: Page, id: number) => detail(page).locator(`[data-pulse-run="${id}"]`);
const toggle = (page: Page) => detail(page).getByRole('switch');

async function openSchedules(page: Page) {
  const head = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  await expect(head).toBeVisible();
  if (await head.getAttribute('aria-pressed') !== 'true') await head.click();
  await ws(page).locator('.ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
}
async function openDetail(page: Page) {
  await openSchedules(page);
  await pulseRow(page).click();
  await expect(detail(page)).toBeVisible();
}
const back = (page: Page) => detail(page).getByRole('button', { name: '返回定时', exact: true }).click();

const inboundOf = (yuan: Yuan, body: string) => (yuan.ledger.db.prepare('SELECT id FROM inbound WHERE body=?').get(body) as { id: string }).id;
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
function seedRun(yuan: Yuan, hours: number, kind: 'do' | 'watch', outcome: string | null, extra: { title?: string; inbound?: string } = {}): number {
  return Number(yuan.ledger.db.prepare('INSERT INTO pulse_runs (at,kind,title,inbound_id,outcome) VALUES (?,?,?,?,?)')
    .run(ago(hours), kind, extra.title ?? null, extra.inbound ?? null, outcome).lastInsertRowid);
}

test('P1 「内置」排在「我的安排」后面，头一行是每小时检查，今天 0 / 3，下面是出厂定时', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSchedules(page);
  const groups = ws(page).locator('.ws-groups[aria-label=日程] section.ws-group');
  await expect(groups).toHaveCount(2);
  expect(await groups.evaluateAll(items => items.map(item => item.getAttribute('data-group')))).toEqual(['mine', 'yuan']);
  const rows = ws(page).locator('section[data-group=yuan] .ws-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toHaveAttribute('data-pulse', '');
  await expect(ws(page).locator('section[data-group=yuan] [data-schedule=sch-morning]')).toHaveCount(1);
  await expect(pulseRow(page)).toContainText('每小时检查');
  await expect(pulseRow(page)).toContainText('今天 0 / 3');
});

test('P2 详情里关掉：回去那行写「关着」，刷新还是关着；再开回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await openDetail(page);
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
  await back(page);
  await expect(pulseRow(page).locator('.ws-row-sub')).toHaveText('已关闭');
  await page.reload();
  await openSchedules(page);
  await expect(pulseRow(page).locator('.ws-row-sub')).toHaveText('已关闭');
  await pulseRow(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await back(page);
  await expect(pulseRow(page).locator('.ws-row-sub')).toContainText('今天');
});

test('P3 最近几次：新的在前，状态词对得上；说了跳到那条回话，派了活打开任务，没出声不是按钮', async ({ page, yuan }) => {
  await yuan.open(page);
  const ticket = await yuan.dispatch(page, '整理发票');
  yuan.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.src_event_ids',json(?)) WHERE id=?").run(JSON.stringify(['pulse-in-b']), ticket);
  const hist = inboundOf(yuan, '历史占位 0');
  const a = seedRun(yuan, 6, 'watch', 'silent');
  const b = seedRun(yuan, 5, 'do', 'silent', { title: '整理发票', inbound: 'pulse-in-b' });
  const c = seedRun(yuan, 4, 'watch', 'sent', { inbound: hist });
  const d = seedRun(yuan, 3, 'watch', 'failed');
  const e = seedRun(yuan, 2, 'do', null, { title: '写周报' });
  await page.reload();
  await openDetail(page);

  const ids = await detail(page).locator('[data-pulse-run]').evaluateAll(items => items.map(item => Number(item.getAttribute('data-pulse-run'))));
  expect(ids).toEqual([e, d, c, b, a]);
  const sub = (id: number) => runRow(page, id).locator('.ws-row-sub');
  await expect(sub(e)).toContainText('进行中');
  await expect(sub(d)).toContainText('失败');
  await expect(sub(c)).toContainText('已发送');
  await expect(sub(b)).toContainText('已派工');
  await expect(sub(a)).toContainText('无需提醒');
  await expect(runRow(page, b)).toContainText('先做 · 整理发票');
  await expect(runRow(page, a)).toContainText('检查到的内容');

  for (const id of [e, d, a]) expect(await runRow(page, id).evaluate(el => el.tagName)).toBe('DIV');
  for (const id of [c, b]) expect(await runRow(page, id).evaluate(el => el.tagName)).toBe('BUTTON');

  await runRow(page, c).click();
  await expect(page.locator(`#message-${hist}`)).toBeInViewport();

  if (!await detail(page).isVisible()) await openDetail(page);
  await runRow(page, b).click();
  await expect(page.locator(`section[data-task-detail="${ticket}"]`)).toBeVisible();
});

test('P4 立即检查：点了变「在看」，回来又能点，页面没报错', async ({ page, yuan }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await yuan.open(page);
  await openDetail(page);
  const look = detail(page).getByRole('button', { name: '立即检查', exact: true });
  const done = page.waitForResponse(r => r.url().endsWith('/api/pulse/run') && r.request().method() === 'POST');
  await look.click();
  const response = await done;
  expect(response.status()).toBe(200);
  await expect(look).toBeEnabled();
  await expect(detail(page)).toBeVisible();
  expect(errors).toEqual([]);
});

test('P5 底下输入框说一句：回车后那句出现在元的主对话里', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '收到。' });
  await yuan.open(page);
  await openDetail(page);
  const input = detail(page).getByRole('textbox', { name: '给元发消息', exact: true });
  await input.fill('下午三点提醒我喝水');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(page.getByRole('log', { name: '对话' }).locator('article.msg-banz')
    .filter({ has: page.locator('[data-message-text]', { hasText: '下午三点提醒我喝水' }) })).toHaveCount(1);
});
