import type { Locator, Page } from '@playwright/test';
import { expect, test, type Yuan } from './fixture.ts';
import { openSettings, sectionOf } from './shared.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

/**
 * 三家模型的调用、一张工人的票和 Claude 的额度读数；时间都从此刻往回数，免得跨天。
 * 过期的额度（resets_at 已过）一条，不该露出来。
 */
function seed(yuan: Yuan, opts: { tickets?: boolean; quotas?: boolean } = {}) {
  const { tickets = true, quotas = true } = opts;
  const db = yuan.ledger.db;
  const call = db.prepare('INSERT INTO model_calls (turn_id, role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, cost_usd, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  // input_tokens = 没命中缓存 + 命中 + 写入。
  call.run('usage-t1', 'brain', 'claude', 'claude-opus-4', 1, 60_000, 45_000, 10_000, 3_000, null, iso(30 * MIN));
  call.run('usage-t2', 'brain', 'codex', 'gpt-6.1-sol', 1, 40_000, 30_000, 10_000, 2_000, null, iso(2 * DAY));
  call.run('usage-t3', 'brain', 'deepseek', 'deepseek-flash', 1, 80_000, 60_000, 20_000, 4_000, 0.01, iso(3 * DAY));
  call.run(null, 'consolidate', 'deepseek', 'deepseek-flash', 1, 30_000, 20_000, 10_000, 1_000, 0.005, iso(DAY));
  if (tickets) {
    const usage = JSON.stringify({ input: 20_000, cache_read: 30_000, cache_write: 0, output: 5_000, total: 55_000 });
    db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,usage,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run('tk-usage-1', '用量验收', '用量验收', 'done', '{}', usage, iso(DAY), iso(40 * MIN));
    db.prepare('INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES (?,?,?,?,?)').run('as-usage-1', 'tk-usage-1', 'claude-code', 'n1', 'done');
  }
  if (quotas) {
    const sample = db.prepare('INSERT INTO quota_samples (who, window, window_mins, used_pct, resets_at, ref, at) VALUES (?,?,?,?,?,?,?)');
    sample.run('brain:claude', 'five_hour', 300, 40, iso(-2 * 60 * MIN), null, iso(5 * MIN));
    sample.run('brain:claude', 'seven_day', 10080, 25, iso(-3 * DAY), null, iso(5 * MIN));
    sample.run('brain:claude', 'seven_day_opus', 10080, 90, iso(60 * MIN), null, iso(5 * MIN));
  }
}

const usage = (page: Page) => sectionOf(page, 'usage');
const view = (page: Page, name: string) => usage(page).getByRole('group', { name: '查看内容' }).getByRole('button', { name, exact: true });
const range = (page: Page, name: string) => usage(page).getByRole('group', { name: '时间范围' }).getByRole('button', { name, exact: true });
const source = (page: Page, name: string) => usage(page).getByRole('group', { name: '使用方' }).getByRole('button', { name, exact: true });
const pageOf = (page: Page, name: string) => usage(page).getByRole('group', { name: '明细按什么分' }).getByRole('button', { name, exact: true });
const big = (page: Page) => usage(page).locator('.usage-num');
const families = (page: Page) => usage(page).locator('li.usage-family');
const rowNames = (page: Page) => usage(page).locator('table.usage-table .usage-name span');
const refresh = (page: Page) => usage(page).getByRole('button', { name: '刷新', exact: true });
const group = (page: Page, name: string): Locator => usage(page).getByRole('region', { name, exact: true });

async function openUsage(page: Page, yuan: Yuan) {
  await yuan.open(page);
  await openSettings(page, 'usage');
  await expect(big(page)).toBeVisible();
}
const errors = (page: Page) => {
  const list: string[] = [];
  page.on('pageerror', e => list.push(e.message));
  page.on('response', r => { if (r.url().includes('/api/settings/usage') && r.status() >= 400) list.push(`${r.status()} ${r.url()}`); });
  return list;
};

test.describe('用量·花费和词元', () => {
  test('花费：美元大数带估算，每家一行，图、合计、费用构成、明细都在', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(view(page, '花费')).toHaveAttribute('aria-pressed', 'true');
    await expect(big(page)).toHaveText(/^\$/);
    await expect(usage(page).locator('.usage-tag')).toHaveText('估算');
    await expect(families(page).filter({ hasText: 'Claude' })).toHaveCount(1);
    await expect(families(page).filter({ hasText: 'Codex' })).toHaveCount(1);
    await expect(families(page).filter({ hasText: 'DeepSeek' })).toHaveCount(1);
    await expect(families(page)).toHaveCount(3);
    await expect(usage(page).locator('h4.usage-title')).toHaveText('每天花费');
    await expect(usage(page).locator('.usage-plot')).toHaveAttribute('aria-label', /每天花费，.+到.+/);
    await expect(usage(page).locator('svg.usage-lines')).toBeVisible();
    const totals = group(page, '合计');
    for (const name of ['处理的词元', '缓存读', '未缓存输入', '输出', '缓存节省']) await expect(totals.locator('dt', { hasText: new RegExp(`^${name}$`) })).toBeVisible();
    const split = group(page, '费用构成');
    for (const name of ['输入', '缓存读', '缓存写', '输出']) await expect(split.locator('.usage-legend li', { hasText: name })).toBeVisible();
    expect(await usage(page).locator('table.usage-table tbody tr').count()).toBeGreaterThan(0);
  });

  test('词元：大数不带美元、没有估算，标题换成词元', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await view(page, '词元').click();
    await expect(view(page, '词元')).toHaveAttribute('aria-pressed', 'true');
    await expect(usage(page).locator('h4.usage-title')).toHaveText('每天词元');
    await expect(group(page, '词元构成')).toBeVisible();
    await expect(group(page, '费用构成')).toHaveCount(0);
    await expect(usage(page).locator('.usage-tag')).toHaveCount(0);
    const text = (await big(page).textContent()) ?? '';
    expect(text.startsWith('$')).toBe(false);
    expect(text).toMatch(/\d/);
  });

  test('时间段：24 小时按小时画、明细没有「每天」；换回 30 天「每天」回来', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(pageOf(page, '每天')).toBeVisible();
    await range(page, '24 小时').click();
    await expect(usage(page).locator('h4.usage-title')).toHaveText('每小时花费');
    await expect(usage(page).locator('.usage-plot')).toHaveAttribute('aria-label', /每小时花费，.+ \d+ 时到.+ \d+ 时/);
    await expect(pageOf(page, '每天')).toHaveCount(0);
    await range(page, '30 天').click();
    await expect(usage(page).locator('h4.usage-title')).toHaveText('每天花费');
    await expect(pageOf(page, '每天')).toBeVisible();
  });

  test('来源：只看工人只剩工人用过的那家，明细换了；没有票时不出现来源行', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(families(page)).toHaveCount(3);
    const before = await rowNames(page).allTextContents();
    await source(page, '工人').click();
    await expect(source(page, '工人')).toHaveAttribute('aria-pressed', 'true');
    await expect(families(page)).toHaveCount(1);
    await expect(families(page).first()).toContainText('Claude');
    await expect.poll(async () => rowNames(page).allTextContents()).not.toEqual(before);
    await source(page, '全部').click();
    await expect(families(page)).toHaveCount(3);
  });

  test('明细分页：工人那页是工人名，用途那页有对话和整理记忆', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await pageOf(page, '工人').click();
    await expect(rowNames(page)).toHaveText(['claude-code']);
    await pageOf(page, '用途').click();
    await expect(rowNames(page).filter({ hasText: /^对话$/ })).toHaveCount(1);
    await expect(rowNames(page).filter({ hasText: /^整理记忆$/ })).toHaveCount(1);
    await expect(rowNames(page).filter({ hasText: /^工人$/ })).toHaveCount(1);
  });

  test('只有模型调用、没有票：不出现「使用方」', async ({ page, yuan }) => {
    seed(yuan, { tickets: false });
    await openUsage(page, yuan);
    await expect(families(page)).toHaveCount(3);
    await expect(usage(page).getByRole('group', { name: '使用方' })).toHaveCount(0);
    await expect(usage(page).getByRole('group', { name: '时间范围' })).toBeVisible();
  });

  test('图：聚焦后左右键移光标，提示里有日期和每家的名字', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    const plot = usage(page).locator('.usage-plot');
    const tip = usage(page).locator('.usage-tip[role=status]');
    await plot.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(tip.locator('.usage-tip-when')).toHaveText(/^\d+月\d+日$/);
    await expect(tip.locator('.usage-tip-row', { hasText: 'Claude' })).toBeVisible();
    await expect(tip.locator('.usage-tip-row', { hasText: 'Codex' })).toBeVisible();
    await expect(tip.locator('.usage-tip-row', { hasText: 'DeepSeek' })).toBeVisible();
    const first = await tip.locator('.usage-tip-when').textContent();
    await page.keyboard.press('ArrowLeft');
    await expect(tip.locator('.usage-tip-when')).not.toHaveText(first ?? '');
    await page.keyboard.press('ArrowRight');
    await expect(tip.locator('.usage-tip-when')).toHaveText(first ?? '');
    await page.keyboard.press('Tab');
    await expect(tip).not.toHaveAttribute('data-on', '');
    await expect(tip.locator('.usage-tip-when')).toHaveCount(0);
  });

  test('刷新：花费、词元、额度里有，一周里没有；点完数据还在、不报错', async ({ page, yuan }) => {
    seed(yuan);
    const failed = errors(page);
    await openUsage(page, yuan);
    await expect(refresh(page)).toBeVisible();
    const before = await big(page).textContent();
    // 打开时自己读的那一次先读完，再点。
    await expect(refresh(page)).not.toHaveAttribute('aria-busy', 'true');
    const done = page.waitForResponse(r => r.url().includes('/api/settings/usage/refresh') && r.request().method() === 'POST');
    await refresh(page).click();
    expect((await done).ok()).toBe(true);
    await expect(refresh(page)).not.toHaveAttribute('aria-busy', 'true');
    await expect(big(page)).toHaveText(before ?? '');
    await expect(families(page)).toHaveCount(3);
    await view(page, '词元').click();
    await expect(refresh(page)).toBeVisible();
    await view(page, '额度').click();
    await expect(refresh(page)).toBeVisible();
    await view(page, '周报').click();
    await expect(refresh(page)).toHaveCount(0);
    expect(failed).toEqual([]);
  });

  test('空账本：大数是 0 词元、明细写「还没用过」、不报错', async ({ page, yuan }) => {
    const failed = errors(page);
    await openUsage(page, yuan);
    await expect(families(page)).toHaveCount(0);
    await expect(big(page)).toHaveText(/^\$0\.00$|^—$/);
    await expect(usage(page).locator('.usage-detail .set-empty')).toHaveText('该时段暂无用量');
    await view(page, '词元').click();
    await expect(big(page)).toHaveText('0');
    await expect(usage(page).locator('.usage-detail .set-empty')).toHaveText('该时段暂无用量');
    expect(failed).toEqual([]);
  });
});

test.describe('用量·额度', () => {
  test('Claude 一组两张卡，各写剩多少；过期的那条不在；用量上限三把尺子', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await view(page, '额度').click();
    const claude = usage(page).locator('section.usage-quotas[aria-label="Claude"]');
    await expect(claude).toBeVisible();
    const cards = claude.locator('.usage-quota');
    await expect(cards).toHaveCount(2);
    await expect(claude.getByRole('group', { name: /^5 小时 剩余 60%/ })).toBeVisible();
    await expect(claude.getByRole('group', { name: /^每周 剩余 75%/ })).toBeVisible();
    await expect(claude.getByRole('group', { name: /Opus/ })).toHaveCount(0);
    const mine = usage(page).getByRole('region', { name: '用量上限', exact: true });
    await expect(mine.locator('.ruler.usage-quota')).toHaveCount(3);
    await expect(mine.locator('.ruler[data-ruler="每个任务"]').getByRole('slider', { name: '每个任务的上限' })).toBeVisible();
    await expect(mine.locator('.ruler[data-ruler="每天"]').getByRole('slider', { name: '每天的上限' })).toBeVisible();
    await expect(mine.locator('.ruler[data-ruler="每月"]').getByRole('slider', { name: '每月的上限' })).toBeVisible();
    await expect(usage(page).locator('section.usage-quotas[aria-label="Codex"]')).toHaveCount(0);
  });

  test('没有任何读数：只剩「用量上限」', async ({ page, yuan }) => {
    await openUsage(page, yuan);
    await view(page, '额度').click();
    await expect(usage(page).getByRole('region', { name: '用量上限', exact: true })).toBeVisible();
    await expect(usage(page).locator('section.usage-quotas:not([aria-label="用量上限"])')).toHaveCount(0);
  });
});

test.describe('用量·额度·装了 Codex', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });
  test('一打开用量就去读，不用切页也不用点刷新；中途换的时间段不被冲掉', async ({ page, yuan }) => {
    let posts = 0;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    await page.route('**/api/settings/usage/refresh', async route => { posts++; await held; await route.continue(); });
    seed(yuan);
    await openUsage(page, yuan);
    await range(page, '30 天').click();
    await view(page, '额度').click();
    await expect(usage(page).getByRole('group', { name: /^每周 剩余 75%/ })).toBeVisible();
    release();
    // Claude 的旧读数（剩 60%、75%）换成现读的。
    await expect(usage(page).getByRole('group', { name: /^5 小时 剩余 85%/ })).toBeVisible();
    await expect(usage(page).getByRole('group', { name: /^每周 剩余 64%/ })).toBeVisible();
    await expect(usage(page).locator('section.usage-quotas[aria-label="Codex"]')).toBeVisible();
    expect(posts).toBe(1);
    await view(page, '花费').click();
    await expect(range(page, '30 天')).toHaveAttribute('aria-pressed', 'true');
    await expect(usage(page).locator('.usage-plot')).toBeVisible();
  });

  test('切到额度当场读 Codex，出一组两张卡', async ({ page, yuan }) => {
    await openUsage(page, yuan);
    await view(page, '额度').click();
    const codex = usage(page).locator('section.usage-quotas[aria-label="Codex"]');
    await expect(codex).toBeVisible();
    await expect(codex.locator('.usage-quota')).toHaveCount(2);
    await expect(codex.getByRole('group', { name: /^5 小时 剩余 70%/ })).toBeVisible();
    await expect(codex.getByRole('group', { name: /^每周 剩余 88%/ })).toBeVisible();
  });
});
