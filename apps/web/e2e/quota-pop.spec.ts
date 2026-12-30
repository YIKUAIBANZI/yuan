import type { Page } from '@playwright/test';
import { expect, test, type Yuan } from './fixture.ts';
import { sectionOf } from './shared.ts';
import { setSetting } from '../../core/src/settings/store.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (fromNowMs: number) => new Date(Date.now() + fromNowMs).toISOString();

/** Claude、Codex（每周用完了）、Antigravity 的 Gemini 组各一行。 */
function seed(yuan: Yuan) {
  const sample = yuan.ledger.db.prepare('INSERT INTO quota_samples (who, window, window_mins, used_pct, resets_at, ref, at) VALUES (?,?,?,?,?,?,?)');
  const add = (who: string, window: string, mins: number, used: number) =>
    sample.run(who, window, mins, used, iso(mins === 300 ? 120 * MIN : 3 * DAY), null, iso(-5 * MIN));
  add('brain:claude', 'five_hour', 300, 40);
  add('brain:claude', 'seven_day', 10080, 25);
  add('brain:codex', 'primary', 300, 10);
  add('brain:codex', 'secondary', 10080, 100);
  add('brain:antigravity', 'Gemini Models/300', 300, 9);
  add('brain:antigravity', 'Gemini Models/10080', 10080, 44);
}

const opener = (page: Page) => page.locator('nav.side').getByRole('button', { name: '额度', exact: true });
const pop = (page: Page) => page.getByRole('dialog', { name: '模型额度' });
const rowOf = (page: Page, name: string) => pop(page).locator('li.quota-row').filter({ hasText: name });
const left = (page: Page, name: string) => rowOf(page, name).locator('.quota-left');
/** 把指针挪到不挨着任何图标的地方。 */
const away = (page: Page) => pop(page).getByRole('heading', { name: '模型额度' }).hover();

async function openPop(page: Page, yuan: Yuan) {
  seed(yuan);
  await yuan.open(page);
  await opener(page).click();
  await expect(pop(page)).toBeVisible();
  await expect(pop(page)).toHaveAttribute('aria-busy', 'false');
}

test('点「额度」开小窗：几家各写剩多少，每周用完的先摆每周的', async ({ page, yuan }) => {
  await openPop(page, yuan);
  await expect(pop(page).locator('li.quota-row')).toHaveCount(3);
  await expect(left(page, 'Claude')).toHaveText('剩余 60%');
  await expect(left(page, 'Antigravity')).toHaveText('剩余 91%');
  await expect(rowOf(page, 'Antigravity')).toContainText('Gemini');
  await expect(left(page, 'Codex')).toHaveText('剩余 0%');
  await expect(rowOf(page, 'Codex')).toContainText('每周限额');
  await expect(rowOf(page, 'Claude')).toContainText('5 小时用量上限');
});

test('指着图标换成每周的，移开换回', async ({ page, yuan }) => {
  await openPop(page, yuan);
  const icon = pop(page).getByRole('button', { name: 'Claude：看每周限额' });
  await icon.hover();
  await expect(left(page, 'Claude')).toHaveText('剩余 75%');
  await expect(rowOf(page, 'Claude')).toContainText('每周限额');
  await expect(pop(page).locator('.quota-chip')).toHaveText('每周限额');
  await expect(left(page, 'Antigravity')).toHaveText('剩余 91%');
  await away(page);
  await expect(left(page, 'Claude')).toHaveText('剩余 60%');
  await expect(pop(page).locator('.quota-chip')).toHaveText('5h 限额');
  // 每周用完的那家反过来：指着看 5 小时的。
  await pop(page).getByRole('button', { name: 'Codex：看5 小时用量上限' }).hover();
  await expect(left(page, 'Codex')).toHaveText('剩余 90%');
});

test('点一下图标钉住，再点松开', async ({ page, yuan }) => {
  await openPop(page, yuan);
  const icon = pop(page).getByRole('button', { name: 'Claude：看每周限额' });
  await icon.click();
  await away(page);
  await expect(icon).toHaveAttribute('aria-pressed', 'true');
  await expect(left(page, 'Claude')).toHaveText('剩余 75%');
  await icon.click();
  await away(page);
  await expect(icon).toHaveAttribute('aria-pressed', 'false');
  await expect(left(page, 'Claude')).toHaveText('剩余 60%');
});

test('「管理用量」关掉小窗，落到 设置·用量 的「额度」页', async ({ page, yuan }) => {
  await openPop(page, yuan);
  await pop(page).getByRole('button', { name: '管理用量' }).click();
  await expect(pop(page)).toBeHidden();
  const views = sectionOf(page, 'usage').getByRole('group', { name: '查看内容' });
  await expect(views.getByRole('button', { name: '额度', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('「添加额度」菜单：每家一个链接，开在新标签页', async ({ page, yuan }) => {
  await openPop(page, yuan);
  await pop(page).getByRole('button', { name: '添加额度' }).click();
  const menu = page.getByRole('menu', { name: '添加额度' });
  await expect(menu.getByRole('menuitem')).toHaveCount(3);
  for (const [name, url] of [['Claude', 'https://claude.ai/settings/usage'], ['Codex', 'https://chatgpt.com/settings/usage'], ['Antigravity', 'https://one.google.com/ai/credits']] as const) {
    const link = menu.getByRole('menuitem', { name, exact: true });
    await expect(link).toHaveAttribute('href', url);
    await expect(link).toHaveAttribute('target', '_blank');
  }
  // Esc 先收菜单，小窗还开着。
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(pop(page)).toBeVisible();
});

test('Esc 关掉小窗', async ({ page, yuan }) => {
  await openPop(page, yuan);
  await page.keyboard.press('Escape');
  await expect(pop(page)).toBeHidden();
});

// 菜单开合的 toggle 事件会冒到小窗上：别被当成小窗自己关了。
test('开「添加额度」菜单再收起：钉住的还钉着', async ({ page, yuan }) => {
  await openPop(page, yuan);
  const icon = pop(page).getByRole('button', { name: 'Claude：看每周限额' });
  await icon.click();
  await pop(page).getByRole('button', { name: '添加额度' }).click();
  const menu = page.getByRole('menu', { name: '添加额度' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(icon).toHaveAttribute('aria-pressed', 'true');
  await expect(left(page, 'Claude')).toHaveText('剩余 75%');
  await expect(opener(page)).toHaveAttribute('aria-expanded', 'true');
});

const ring = (page: Page) => opener(page).locator('.quota-ring');
const arc = (page: Page) => ring(page).locator('.quota-arc');
/** 记下看板自己发的现读。 */
function refreshes(page: Page) {
  const sent: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/api/settings/quota/refresh')) sent.push(r.url()); });
  return sent;
}
const quotaRead = (page: Page) => page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/api/settings/quota'));
/** 说一句，等元回完、看板跟着又读了一次账本。 */
async function sayAndWait(page: Page, yuan: Yuan) {
  // 看板靠最后一句的时间认出元又说了话，那个时间只到秒：和铺好的旧消息落在同一秒就不会再读。
  await page.waitForTimeout(1000 - Date.now() % 1000);
  const read = quotaRead(page);
  await yuan.send(page, '在吗');
  await read;
  // 读回来之后要不要现读是紧接着定的，留一拍让它发出来。
  await page.waitForTimeout(500);
}
/** 一条 Claude 读数：5 小时和每周各用了多少、多久前读的。 */
function claudeQuota(yuan: Yuan, short: number, week: number, minsAgo: number) {
  const sample = yuan.ledger.db.prepare('INSERT INTO quota_samples (who, window, window_mins, used_pct, resets_at, ref, at) VALUES (?,?,?,?,?,?,?)');
  sample.run('brain:claude', 'five_hour', 300, short, iso(120 * MIN), null, iso(-minsAgo * MIN));
  sample.run('brain:claude', 'seven_day', 10080, week, iso(3 * DAY), null, iso(-minsAgo * MIN));
}

test.describe('左栏底下那一圈', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });
  /** Claude 排到打头。 */
  const claudeFirst = (yuan: Yuan) => setSetting(yuan.ledger, 'brain.chain', ['claude', 'codex', 'deepseek']);

  test('写的和账本读数一致；读数新，不自己现读', async ({ page, yuan }) => {
    claudeFirst(yuan);
    claudeQuota(yuan, 38, 15, 5);
    const sent = refreshes(page);
    await yuan.open(page);
    await expect(opener(page)).toContainText('Claude');
    await expect(opener(page)).toContainText('5h剩 62%');
    await expect(arc(page)).toHaveAttribute('stroke-dasharray', '62 100');
    await expect(ring(page)).toHaveAttribute('data-tone', 'mid');
    await sayAndWait(page, yuan);
    expect(sent).toHaveLength(0);
  });

  test('读数旧了自己现读一次，读不到也不接着读；点开才再读', async ({ page, yuan }) => {
    claudeFirst(yuan);
    claudeQuota(yuan, 38, 15, 45);
    // 头一次现读当作没读到新数：账本还是旧的。
    let failing = true;
    await page.route('**/api/settings/quota/refresh', async route => {
      if (!failing) return route.continue();
      failing = false;
      return route.fulfill({ response: await route.fetch({ url: route.request().url().replace(/\/refresh$/, ''), method: 'GET' }) });
    });
    const sent = refreshes(page);
    await yuan.open(page);
    await expect.poll(() => sent.length).toBe(1);
    await sayAndWait(page, yuan);
    expect(sent).toHaveLength(1);
    await expect(arc(page)).toHaveAttribute('stroke-dasharray', '62 100');
    // 假 claude 现报的是用了 15%。
    await opener(page).click();
    await expect(opener(page)).toContainText('5h剩 85%');
    await expect(arc(page)).toHaveAttribute('stroke-dasharray', '85 100');
  });

  test('每周用完了：写每周剩 0%，圈是用完的颜色', async ({ page, yuan }) => {
    claudeFirst(yuan);
    claudeQuota(yuan, 20, 100, 5);
    await yuan.open(page);
    await expect(opener(page)).toContainText('每周剩 0%');
    await expect(ring(page)).toHaveAttribute('data-tone', 'empty');
    await expect(arc(page)).toHaveCount(0);
  });
});

test('打头的大脑没有额度读数：只有名字和底圈，不自己现读', async ({ page, yuan }) => {
  // 别家的读数不该算到它头上。
  claudeQuota(yuan, 38, 15, 45);
  const sent = refreshes(page);
  const read = quotaRead(page);
  await yuan.open(page);
  await read;
  await expect(opener(page).locator('.quota-dock-name')).toHaveText('DeepSeek');
  await expect(opener(page).locator('.quota-dock-left')).toHaveCount(0);
  await expect(ring(page).locator('circle')).toHaveCount(1);
  await sayAndWait(page, yuan);
  expect(sent).toHaveLength(0);
});
