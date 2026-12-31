import type { Page } from '@playwright/test';
import { expect, test, type Yuan } from './fixture.ts';
import { openSettings, sectionOf } from './shared.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
/** 日历里的日期按 core 配置的时区认。 */
const dayAgo = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - n * DAY));

const addCall = (yuan: Yuan, provider: string, model: string, input: number, hit: number, miss: number, output: number, agoMs: number, turn: string | null = null, role = 'brain') =>
  yuan.ledger.db.prepare('INSERT INTO model_calls (turn_id, role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, cost_usd, at) VALUES (?,?,?,?,1,?,?,?,?,NULL,?)')
    .run(turn, role, provider, model, input, hit, miss, output, iso(agoMs));

/**
 * 三家模型的调用、一张工人的票（算在 Claude 头上）和 Claude 的额度读数；时间都从此刻往回数。
 * 词元：Claude 6.3 万 + 票 5.5 万，Codex 4.2 万（两天前），DeepSeek 8.4 万（三天前）+ 3.1 万（昨天）。合计 27.5 万。
 * 过期的额度（resets_at 已过）一条，不该露出来。
 */
function seed(yuan: Yuan, opts: { quotas?: boolean } = {}) {
  const { quotas = true } = opts;
  const db = yuan.ledger.db;
  // input_tokens = 没命中缓存 + 命中 + 写入。
  addCall(yuan, 'claude', 'claude-opus-4', 60_000, 45_000, 10_000, 3_000, 30 * MIN, 'usage-t1');
  addCall(yuan, 'codex', 'gpt-6.1-sol', 40_000, 30_000, 10_000, 2_000, 2 * DAY, 'usage-t2');
  addCall(yuan, 'deepseek', 'deepseek-flash', 80_000, 60_000, 20_000, 4_000, 3 * DAY, 'usage-t3');
  addCall(yuan, 'deepseek', 'deepseek-flash', 30_000, 20_000, 10_000, 1_000, DAY, null, 'consolidate');
  const usage = JSON.stringify({ input: 20_000, cache_read: 30_000, cache_write: 0, output: 5_000, total: 55_000 });
  db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,usage,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run('tk-usage-1', '用量验收', '用量验收', 'done', '{}', usage, iso(DAY), iso(40 * MIN));
  db.prepare('INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES (?,?,?,?,?)').run('as-usage-1', 'tk-usage-1', 'claude-code', 'n1', 'done');
  if (quotas) {
    const sample = db.prepare('INSERT INTO quota_samples (who, window, window_mins, used_pct, resets_at, ref, at) VALUES (?,?,?,?,?,?,?)');
    sample.run('brain:claude', 'five_hour', 300, 40, iso(-2 * 60 * MIN), null, iso(5 * MIN));
    sample.run('brain:claude', 'seven_day', 10080, 25, iso(-3 * DAY), null, iso(5 * MIN));
    sample.run('brain:claude', 'seven_day_opus', 10080, 90, iso(60 * MIN), null, iso(5 * MIN));
  }
}
/** 再记一条很久以前的调用，让「记了多少天」超过 90。 */
const seedOld = (yuan: Yuan) => addCall(yuan, 'claude', 'claude-opus-4', 1_000, 0, 1_000, 0, 120 * DAY);

const usage = (page: Page) => sectionOf(page, 'usage');
const unit = (page: Page, name: string) => usage(page).getByRole('group', { name: '单位' }).getByRole('button', { name, exact: true });
const ranges = (page: Page) => usage(page).getByRole('group', { name: '时间范围' });
const range = (page: Page, name: string) => ranges(page).getByRole('button', { name, exact: true });
const total = (page: Page) => usage(page).getByRole('region', { name: '总计', exact: true });
const title = (page: Page) => total(page).locator('.usage-title');
const big = (page: Page) => total(page).locator('.usage-num');
const calendar = (page: Page) => total(page).getByRole('group', { name: '日历' });
const cell = (page: Page, ago: number) => calendar(page).locator(`button.heat-cell[data-day="${dayAgo(ago)}"]`);
const hours = (page: Page) => total(page).getByRole('img', { name: '这天每小时的用量' });
const families = (page: Page) => usage(page).getByRole('region', { name: '各家用量', exact: true });
const rows = (page: Page) => families(page).locator('[data-family]');
const family = (page: Page, id: string) => families(page).locator(`[data-family="${id}"]`);
const amount = (page: Page, id: string) => family(page, id).locator('.usage-fam-row .usage-amount');
const nameButton = (page: Page, id: string) => family(page, id).locator('button.usage-fam-name');
const split = (page: Page, name: string) => usage(page).getByRole('region', { name, exact: true }).locator('.usage-legend li');
const roles = (page: Page) => usage(page).getByRole('region', { name: '用在哪', exact: true }).locator('.usage-row-name');
const refresh = (page: Page) => usage(page).getByRole('button', { name: '刷新', exact: true });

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

test.describe('用量', () => {
  test('打开是词元、近 7 天：大数、构成、各家、用在哪都在', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(unit(page, '词元')).toHaveAttribute('aria-pressed', 'true');
    await expect(range(page, '7 天')).toHaveAttribute('aria-pressed', 'true');
    await expect(title(page)).toHaveText('近 7 天');
    await expect(big(page)).toHaveText('27.5 万');
    await expect(total(page).locator('.usage-sub').first()).toHaveText('3 轮 · 1 个任务');
    await expect(rows(page)).toHaveCount(3);
    await expect(amount(page, 'claude')).toHaveText('11.8 万');
    await expect(amount(page, 'deepseek')).toHaveText('11.5 万');
    await expect(amount(page, 'codex')).toHaveText('4.2 万');
    await expect(split(page, '词元构成')).toHaveText(['输入7 万', '缓存读18.5 万', '缓存写5,000', '输出1.5 万']);
    await expect(roles(page)).toHaveText(['对话', '工人', '整理记忆']);
  });

  test('切到花费：大数是估算的美元、构成换成费用；切回词元复原', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await unit(page, '花费').click();
    await expect(unit(page, '花费')).toHaveAttribute('aria-pressed', 'true');
    // DeepSeek 分高峰低谷，合计差一分。
    await expect(big(page)).toHaveText(/^\$0\.(18|19)$/);
    await expect(total(page).locator('.usage-tag')).toHaveText('估算');
    await expect(amount(page, 'codex')).toHaveText('$0.04');
    await expect(split(page, '费用构成')).toHaveCount(4);
    await expect(usage(page).getByRole('region', { name: '词元构成' })).toHaveCount(0);
    await unit(page, '词元').click();
    await expect(big(page)).toHaveText('27.5 万');
    await expect(total(page).locator('.usage-tag')).toHaveCount(0);
  });

  test('点某天：大数、构成、各家、用在哪换成那天，出 24 小时条；再点放开', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(hours(page)).toHaveCount(0);
    await cell(page, 2).click();
    await expect(cell(page, 2)).toHaveAttribute('aria-pressed', 'true');
    await expect(title(page)).toHaveText(/^\d+月\d+日 周.$/);
    await expect(big(page)).toHaveText('4.2 万');
    await expect(split(page, '词元构成')).toHaveText(['输入1 万', '缓存读3 万', '缓存写0', '输出2,000']);
    await expect(amount(page, 'codex')).toHaveText('4.2 万');
    await expect(amount(page, 'claude')).toHaveText('0');
    await expect(roles(page)).toHaveText(['对话']);
    await expect(hours(page).locator('i')).toHaveCount(24);
    await cell(page, 2).click();
    await expect(cell(page, 2)).toHaveAttribute('aria-pressed', 'false');
    await expect(title(page)).toHaveText('近 7 天');
    await expect(big(page)).toHaveText('27.5 万');
    await expect(hours(page)).toHaveCount(0);
  });

  test('选着某天时换时间段：那天放开', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await cell(page, 3).click();
    await expect(big(page)).toHaveText('8.4 万');
    await range(page, '30 天').click();
    await expect(title(page)).toHaveText('近 30 天');
    await expect(big(page)).toHaveText('27.5 万');
    await expect(cell(page, 3)).toHaveAttribute('aria-pressed', 'false');
    await expect(hours(page)).toHaveCount(0);
  });

  test('方向键移动选中的那天：上下差一天，左右差一周', async ({ page, yuan }) => {
    seed(yuan);
    seedOld(yuan);
    await openUsage(page, yuan);
    await cell(page, 0).focus();
    for (const [key, ago] of [['ArrowUp', 1], ['ArrowLeft', 8], ['ArrowDown', 7], ['ArrowRight', 0]] as const) {
      await page.keyboard.press(key);
      await expect(cell(page, ago)).toHaveAttribute('aria-pressed', 'true');
      await expect(cell(page, ago)).toBeFocused();
    }
  });

  test('指着一家：标题和大数换成那家，移开恢复；点开列出型号', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await nameButton(page, 'deepseek').hover();
    await expect(title(page)).toHaveText('DeepSeek · 近 7 天');
    await expect(big(page)).toHaveText('11.5 万');
    await title(page).hover();
    await expect(title(page)).toHaveText('近 7 天');
    await expect(big(page)).toHaveText('27.5 万');

    await nameButton(page, 'deepseek').click();
    await expect(nameButton(page, 'deepseek')).toHaveAttribute('aria-expanded', 'true');
    await expect(family(page, 'deepseek').locator('.usage-row-name')).toHaveText(['deepseek-flash']);
    await expect(family(page, 'deepseek').locator('.usage-row .usage-amount')).toHaveText(['11.5 万']);
    await nameButton(page, 'deepseek').click();
    await expect(family(page, 'deepseek').locator('.usage-row')).toHaveCount(0);
  });

  test('不到 1% 又没额度的几家并成「其余 2 家」，点开看是谁；只有一家就直接列出', async ({ page, yuan }) => {
    seed(yuan);
    addCall(yuan, 'jev', 'jev-1.14.0', 100, 0, 100, 0, DAY);
    await openUsage(page, yuan);
    await expect(rows(page)).toHaveCount(4);
    await expect(nameButton(page, 'jev')).toHaveText('Jev');
    addCall(yuan, 'mystery', 'm1', 200, 0, 200, 0, DAY);
    await range(page, '30 天').click();
    await expect(nameButton(page, 'rest')).toHaveText('其余 2 家');
    await expect(rows(page)).toHaveCount(4);
    await expect(family(page, 'jev')).toHaveCount(0);
    await expect(amount(page, 'rest')).toHaveText('300');
    await nameButton(page, 'rest').click();
    await expect(family(page, 'rest').locator('.usage-row-name')).toHaveText(['mystery', 'Jev']);
  });

  test('记录不到 90 天没有「1 年」', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    await expect(ranges(page).getByRole('button')).toHaveText(['7 天', '30 天', '90 天']);
  });

  test('记录超过 90 天有「1 年」，点了日历画 53 周', async ({ page, yuan }) => {
    seed(yuan);
    seedOld(yuan);
    await openUsage(page, yuan);
    await expect(ranges(page).getByRole('button')).toHaveText(['7 天', '30 天', '90 天', '1 年']);
    // 头一列是周几的字，往后一周一列。
    const columns = () => calendar(page).evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    expect(await columns()).toBe(15);
    await expect(cell(page, 120)).toHaveCount(0);
    await range(page, '1 年').click();
    await expect(title(page)).toHaveText('近 1 年');
    await expect(cell(page, 120)).toBeVisible();
    expect(await columns()).toBe(54);
  });

  test('额度：行里读得到剩多少，过期的那条不在；用量上限三把尺子', async ({ page, yuan }) => {
    seed(yuan);
    await openUsage(page, yuan);
    const claude = family(page, 'claude');
    await expect(claude.getByRole('group', { name: /^5 小时 剩余 60%/ })).toBeVisible();
    await expect(claude.getByRole('group', { name: /^每周 剩余 75%/ })).toBeVisible();
    await nameButton(page, 'claude').click();
    await expect(family(page, 'claude').locator('.usage-row-name', { hasText: 'claude-opus-4' })).toBeVisible();
    await expect(usage(page).getByRole('group', { name: /Opus/ })).toHaveCount(0);
    const mine = usage(page).getByRole('region', { name: '用量上限', exact: true });
    await expect(mine.getByRole('slider')).toHaveCount(3);
    for (const name of ['每个任务的上限', '每天的上限', '每月的上限']) await expect(mine.getByRole('slider', { name, exact: true })).toBeVisible();
  });

  test('刷新：点完数据还在、不报错', async ({ page, yuan }) => {
    seed(yuan);
    const failed = errors(page);
    await openUsage(page, yuan);
    // 打开时自己读的那一次先读完，再点。
    await expect(refresh(page)).not.toHaveAttribute('aria-busy', 'true');
    const done = page.waitForResponse(r => r.url().includes('/api/settings/usage/refresh') && r.request().method() === 'POST');
    await refresh(page).click();
    expect((await done).ok()).toBe(true);
    await expect(refresh(page)).not.toHaveAttribute('aria-busy', 'true');
    await expect(big(page)).toHaveText('27.5 万');
    await expect(rows(page)).toHaveCount(3);
    expect(failed).toEqual([]);
  });

  test('空账本：大数是 0、写「暂无用量」、上限还在、不报错', async ({ page, yuan }) => {
    const failed = errors(page);
    await openUsage(page, yuan);
    await expect(big(page)).toHaveText('0');
    await expect(usage(page).getByText('暂无用量', { exact: true })).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await expect(usage(page).getByRole('slider')).toHaveCount(3);
    await unit(page, '花费').click();
    await expect(big(page)).toHaveText('—');
    expect(failed).toEqual([]);
  });

  test('周报推进二级页，返回还在用量页', async ({ page, yuan }) => {
    await openUsage(page, yuan);
    await usage(page).getByRole('button', { name: '周报', exact: true }).click();
    await expect(usage(page).locator('section.week-metrics[aria-label="一周指标"]')).toBeVisible();
    await expect(total(page)).toBeHidden();
    await usage(page).getByRole('button', { name: '返回用量', exact: true }).click();
    await expect(total(page)).toBeVisible();
    await expect(usage(page).locator('section.week-metrics')).toHaveCount(0);
  });

  test('375 宽：默认和 1 年都没有横向溢出', async ({ page, yuan }) => {
    seed(yuan);
    seedOld(yuan);
    await openUsage(page, yuan);
    await page.setViewportSize({ width: 375, height: 812 });
    /** 页面和设置内容区各多出来多少像素。 */
    const over = () => usage(page).locator('.settings-root .sheet-body').evaluate(el => [
      document.documentElement.scrollWidth - document.documentElement.clientWidth, el.scrollWidth - el.clientWidth,
    ]);
    await expect.poll(over).toEqual([0, 0]);
    await range(page, '1 年').click();
    await expect(title(page)).toHaveText('近 1 年');
    await expect.poll(over).toEqual([0, 0]);
    await nameButton(page, 'claude').click();
    await expect(family(page, 'claude').locator('.usage-row').first()).toBeVisible();
    await expect.poll(over).toEqual([0, 0]);
  });
});

test.describe('用量·装了 Codex', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });
  test('一打开用量就去读，不用点刷新；中途换的时间段不被冲掉', async ({ page, yuan }) => {
    let posts = 0;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    await page.route('**/api/settings/usage/refresh', async route => { posts++; await held; await route.continue(); });
    seed(yuan);
    await openUsage(page, yuan);
    await range(page, '30 天').click();
    await expect(title(page)).toHaveText('近 30 天');
    await expect(family(page, 'claude').getByRole('group', { name: /^每周 剩余 75%/ })).toBeVisible();
    release();
    // Claude 的旧读数（剩 60%、75%）换成现读的。
    await expect(family(page, 'claude').getByRole('group', { name: /^5 小时 剩余 85%/ })).toBeVisible();
    await expect(family(page, 'claude').getByRole('group', { name: /^每周 剩余 64%/ })).toBeVisible();
    await expect(family(page, 'codex').getByRole('group', { name: /^5 小时 剩余 70%/ })).toBeVisible();
    await expect(family(page, 'codex').getByRole('group', { name: /^每周 剩余 88%/ })).toBeVisible();
    await expect(range(page, '30 天')).toHaveAttribute('aria-pressed', 'true');
    await expect(title(page)).toHaveText('近 30 天');
    expect(posts).toBe(1);
  });
});
