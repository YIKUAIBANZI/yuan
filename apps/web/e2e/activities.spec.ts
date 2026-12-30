import type { Page } from '@playwright/test';
import type { ActivitiesResponse, ActivityDetail, ActivityItem, ActivitySource, ActivityState } from '@yuan/shared';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openConfig } from './shared.ts';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const item = (n: number, id: string, state: ActivityState, title: string, result: string | null, source: ActivitySource = 'chat'): ActivityItem =>
  ({ id, state, source, title, result, at: ago(n * 60_000), rating: null, note: null });
const HEAD = [
  item(1, 'r-run', 'running', '比机票价格', null),
  item(2, 'r-done', 'done', '整理发票', '39 张都归好了'),
  item(3, 'r-wait', 'wait', '云南行程', '几号走还没定'),
  item(4, 'r-failed', 'failed', '竞品周报', '磁盘满了', 'schedule'),
  item(5, 'r-replied', 'replied', '问作息', '七点起'),
  item(6, 'r-silent', 'silent', '每小时检查', null, 'self'),
  item(7, 'r-stopped', 'stopped', '归档照片', '停在第 12 张', 'assign'),
];

/** 假的活动接口：30 件一页，测试中途改 items 就是 core 那边变了。 */
type Feed = { items: ActivityItem[]; marked: number; broken: boolean; eventId: string; lists: string[]; details: number; result: string; puts: unknown[]; rates: unknown[] };
const feed = (over: Partial<Feed> = {}): Feed => ({
  items: [...HEAD, ...Array.from({ length: 33 }, (_, i) => item(100 + i, `old-${i}`, 'done', `旧事 ${i}`, '写好了'))],
  marked: 0, broken: false, eventId: '', lists: [], details: 0, result: '磁盘满了', puts: [], rates: [], ...over,
});

const detailOf = (row: ActivityItem, f: Feed): ActivityDetail => ({
  ...row, result: row.id === 'r-failed' ? f.result : row.result, rate_id: 'turn-rate', role: { version: 2, latest: 4 },
  tasks: [{ id: 'tkt-gone', title: '抓官网更新', word: '未完成' }],
  rounds: [{
    turn_id: 'turn-1', source: row.source, started_at: ago(600_000), ended_at: ago(500_000), said: '把竞品周报写出来',
    jump: { event_id: f.eventId, conv: 'main' }, model: 'Claude Opus 5.6', files: [{ id: 'f1', name: '竞品周报.md', size: 4200, turn_id: 'turn-1', ticket_id: null, path: '/tmp/竞品周报.md', created_at: ago(500_000) }],
    steps: [
      { id: 's1', turn_id: 'turn-1', seq: 1, tool: 'read_file', verb: '读', title: 'docs/上周.md', status: 'done', detail: '', started_at: ago(590_000), ended_at: ago(580_000) },
      { id: 's2', turn_id: 'turn-1', seq: 2, tool: 'bash', verb: '跑', title: 'cp report.md /Volumes/data', status: 'failed', detail: 'No space left on device', started_at: ago(570_000), ended_at: ago(560_000) },
    ],
  }],
});

async function serve(page: Page, f: Feed) {
  // 事件由测试自己递给看板正开着的那条事件流。
  await page.addInitScript(() => {
    const Real = window.EventSource; const opened: EventSource[] = [];
    Object.assign(window, { opened });
    window.EventSource = class extends Real { constructor(url: string | URL, init?: EventSourceInit) { super(url, init); opened.push(this); } };
  });
  await page.route(u => u.pathname === '/api/activities', route => {
    const before = new URL(route.request().url()).searchParams.get('before');
    f.lists.push(before ?? '');
    if (f.broken) return route.fulfill({ status: 500, json: {} });
    const from = Number(before ?? 0);
    const body: ActivitiesResponse = { items: f.items.slice(from, from + 30), next: f.items.length > from + 30 ? String(from + 30) : null, marked: f.marked };
    return route.fulfill({ json: body });
  });
  await page.route(u => /^\/api\/activities\/[^/]+(\/note)?$/.test(u.pathname), route => {
    const [, , , id, note] = new URL(route.request().url()).pathname.split('/');
    const row = f.items.find(i => i.id === id);
    if (!row) return route.fulfill({ status: 404, json: {} });
    if (note) {
      const body = route.request().postDataJSON() as { note: string };
      f.puts.push({ method: route.request().method(), id, body });
      row.note = body.note || null;
      return route.fulfill({ json: row });
    }
    f.details++;
    return route.fulfill({ json: detailOf(row, f) });
  });
  await page.route(u => u.pathname === '/api/feedback', route => { f.rates.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
}

const emit = (page: Page, type: string, data: object) => page.evaluate(([type, data]) => {
  (window as unknown as { opened: EventSource[] }).opened.at(-1)?.dispatchEvent(new MessageEvent(type, { data }));
}, [type, JSON.stringify(data)] as const);
const pane = (page: Page) => page.locator('#workspace');
const rows = (page: Page) => pane(page).locator('[data-row-run]');
const row = (page: Page, id: string) => pane(page).locator(`[data-row-run="${id}"]`);
const tabOf = (page: Page, name: '活动' | '配置') => pane(page).locator('.ws-tabs').getByRole('button', { name, exact: true });
const toBottom = (page: Page) => pane(page).locator('.ws-scroll').evaluate(e => { e.scrollTop = e.scrollHeight; });
const composer = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true });
const noteBox = (page: Page) => pane(page).getByRole('textbox', { name: '补充反馈' });

async function start(page: Page, yuan: Yuan, f: Feed) {
  await serve(page, f);
  await yuan.open(page);
  await page.locator('button.who-main[aria-controls="workspace"]').click();
}

test('点头像默认看到活动；「配置」里原来的卡都在，选的格刷新后记得住', async ({ page, yuan }) => {
  await start(page, yuan, feed());
  await expect(tabOf(page, '活动')).toHaveAttribute('aria-pressed', 'true');
  await expect(row(page, 'r-done')).toBeVisible();
  await expect(pane(page).locator('.profile-card')).toHaveCount(0);
  await openConfig(page);
  await expect(pane(page).locator('.profile-card')).toHaveCount(3);
  await expect(pane(page).locator('[data-text="SOUL.md"]')).toBeVisible();
  await expect(pane(page).locator('[data-text="AGENTS.md"]')).toBeVisible();
  await expect(pane(page).locator('[data-page="memory"]')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await page.reload();
  await expect(tabOf(page, '配置')).toHaveAttribute('aria-pressed', 'true');
  await expect(pane(page).locator('.profile-card')).toHaveCount(3);
  await tabOf(page, '活动').click();
  await expect(tabOf(page, '活动')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(tabOf(page, '活动')).toHaveAttribute('aria-pressed', 'true');
  await expect(row(page, 'r-done')).toBeVisible();
});

test('列表：只有做完的是绿勾，处理过的是灰勾，失败的写着「未完成」', async ({ page, yuan }) => {
  await start(page, yuan, feed({ items: HEAD }));
  await expect(rows(page)).toHaveCount(HEAD.length);
  await expect(pane(page).locator('.row-mark[data-mark="ok"]')).toHaveCount(1);
  await expect(row(page, 'r-done').locator('.row-mark')).toHaveAttribute('data-mark', 'ok');
  // 别的状态连图形也不能和绿勾一样。
  const check = await row(page, 'r-done').locator('.row-mark').innerHTML();
  for (const other of HEAD.filter(i => i.state !== 'done')) expect(await row(page, other.id).locator('.row-mark').innerHTML(), other.state).not.toBe(check);
  await expect(row(page, 'r-failed')).toContainText('定时 · 未完成 · 磁盘满了');
  const replied = row(page, 'r-replied').locator('.row-mark');
  await expect(replied).toHaveAccessibleName('已处理');
  await expect(replied).toHaveAttribute('data-mark', 'seen');
});

test('滚到底取下一页', async ({ page, yuan }) => {
  const f = feed();
  await start(page, yuan, f);
  await expect(rows(page)).toHaveCount(30);
  await toBottom(page);
  await expect(rows(page)).toHaveCount(40);
  expect(f.lists.filter(Boolean)).toEqual(['30']);
});

test('一件都没有', async ({ page, yuan }) => {
  await start(page, yuan, feed({ items: [] }));
  await expect(pane(page).getByText('暂无活动')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test('读取失败', async ({ page, yuan }) => {
  await start(page, yuan, feed({ broken: true }));
  await expect(pane(page).getByRole('alert').filter({ hasText: '活动读取失败' })).toBeVisible();
  await expect(pane(page).getByText('暂无活动')).toHaveCount(0);
});

test('详情画出经过；Esc 和返回都回到那一行', async ({ page, yuan }) => {
  await start(page, yuan, feed());
  await row(page, 'r-failed').focus();
  await page.keyboard.press('Enter');
  const run = pane(page).locator('.run-page');
  await expect(run.locator('.thread-title')).toHaveText('竞品周报');
  await expect(run.locator('.thread-status')).toHaveText('未完成');
  await expect(run.getByText('把竞品周报写出来')).toBeVisible();
  await expect(run.getByText('docs/上周.md')).toBeVisible();
  await expect(run.getByText('cp report.md /Volumes/data')).toBeVisible();
  await expect(run.getByText('竞品周报.md')).toBeVisible();
  await expect(run.getByText('抓官网更新')).toBeVisible();
  await expect(run.getByText('Claude Opus 5.6 · 岗位说明第 2 版，现在是第 4 版')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(run).toHaveCount(0);
  await expect(row(page, 'r-failed')).toBeFocused();
  await page.keyboard.press('Enter');
  await run.getByRole('button', { name: '返回活动' }).click();
  await expect(run).toHaveCount(0);
  await expect(row(page, 'r-failed')).toBeFocused();
});

test('「查看对话」跳回对话里那一句', async ({ page, yuan }) => {
  const said = yuan.ledger.db.prepare("SELECT id FROM inbound WHERE body='历史占位 1'").get() as { id: string };
  await start(page, yuan, feed({ eventId: said.id }));
  const message = page.locator(`[data-message-id="${said.id}"]`);
  await expect(message).not.toBeInViewport();
  await row(page, 'r-failed').click();
  await pane(page).getByRole('button', { name: '查看对话' }).click();
  await expect(message).toBeInViewport();
  await expect(message).toContainText('历史占位 1');
});

test('写「补充反馈」发 PUT；打字时来了重新读取，字不丢', async ({ page, yuan }) => {
  const f = feed();
  await start(page, yuan, f);
  await row(page, 'r-failed').click();
  await noteBox(page).pressSequentially('没查磁盘');
  f.result = '重新读取到的新结果';
  await emit(page, 'activities.changed', { conv: 'main' });
  await expect(pane(page).locator('.run-result')).toHaveText('重新读取到的新结果');
  await expect(noteBox(page)).toHaveValue('没查磁盘');
  await expect(noteBox(page)).toBeFocused();
  await noteBox(page).pressSequentially('就开跑');
  await page.keyboard.press('Enter');
  await expect(pane(page).getByRole('status', { name: '保存状态' })).toHaveText('已保存');
  expect(f.puts.at(-1)).toEqual({ method: 'PUT', id: 'r-failed', body: { note: '没查磁盘就开跑' } });
  await expect(noteBox(page)).toHaveValue('没查磁盘就开跑');
  await page.keyboard.press('Escape');
  await expect(row(page, 'r-failed').getByRole('img', { name: '标过' })).toBeVisible();
});

test('点 👎 记在 rate_id 那一轮上', async ({ page, yuan }) => {
  const f = feed();
  await start(page, yuan, f);
  await row(page, 'r-failed').click();
  const bad = pane(page).getByRole('button', { name: '不好', exact: true });
  await bad.click();
  await expect(bad).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => f.rates).toEqual([{ target_kind: 'reply', target_id: 'turn-rate', signal: 'reject' }]);
});

test('标过的不到三件没有「复盘」，到三件才有；点了只放进输入框', async ({ page, yuan }) => {
  const f = feed({ marked: 2 });
  await start(page, yuan, f);
  const review = pane(page).getByRole('button', { name: /^复盘/ });
  await expect(row(page, 'r-done')).toBeVisible();
  await expect(review).toHaveCount(0);
  f.marked = 3;
  await emit(page, 'activities.changed', { conv: 'main' });
  await expect(review).toHaveText('复盘 · 3 件标过的');
  const said = () => (yuan.ledger.db.prepare('SELECT count(*) AS n FROM inbound').get() as { n: number }).n;
  const before = said();
  await review.click();
  await expect(composer(page)).toHaveValue('复盘一下我标过的活动');
  // 自动发出去的话，这会儿账本早就多一条、框也空了。
  await page.waitForTimeout(1000);
  await expect(composer(page)).toHaveValue('复盘一下我标过的活动');
  expect(said()).toBe(before);
});

for (const where of ['停在活动页', '切在配置页'] as const) test(`删除东西后旧页里的条目不再留着（${where}）`, async ({ page, yuan }) => {
  const f = feed();
  await start(page, yuan, f);
  await expect(rows(page)).toHaveCount(30);
  await toBottom(page);
  await expect(row(page, 'old-30')).toBeAttached();
  if (where === '切在配置页') await openConfig(page);
  // old-30 在第二页，重读第一页盖不到它。
  f.items = f.items.filter(i => i.id !== 'old-30');
  const reads = f.lists.length;
  await emit(page, 'forgets.changed', {});
  if (where === '切在配置页') await tabOf(page, '活动').click();
  // 换格走视图过渡，列表画出来了再看、再滚。
  await expect(row(page, 'r-done')).toBeVisible();
  await expect.poll(() => f.lists.length).toBeGreaterThan(reads);
  await expect(row(page, 'old-30')).toHaveCount(0);
  await toBottom(page);
  await expect(row(page, 'old-32')).toBeAttached();
  await expect(row(page, 'old-30')).toHaveCount(0);
});

test('正看着的那件被删除了：详情不再留着它的话', async ({ page, yuan }) => {
  const f = feed();
  await start(page, yuan, f);
  await row(page, 'r-failed').click();
  await expect(pane(page).getByText('把竞品周报写出来')).toBeVisible();
  f.items = f.items.filter(i => i.id !== 'r-failed');
  await emit(page, 'forgets.changed', {});
  await expect(pane(page).getByText('该活动已不存在')).toBeVisible();
  await expect(pane(page).getByText('把竞品周报写出来')).toHaveCount(0);
  await expect(pane(page).getByText('竞品周报', { exact: true })).toHaveCount(0);
});
