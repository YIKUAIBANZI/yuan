import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { backToModels, duty, openConfig, openOrder, orderRadios, sectionOf } from './shared.ts';

// 去重之后的看板：同一件事只在一个地方做。
const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
async function dock(page: Page, name: '任务') {
  await settle(page);
  const toggle = page.locator(`.chat-head button.head-toggle[aria-label="${name}"]`);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}
async function openProfile(page: Page) {
  await settle(page);
  const who = page.locator('button.who-main');
  if (await who.getAttribute('aria-pressed') !== 'true') await who.click();
  await expect(who).toHaveAttribute('aria-pressed', 'true');
}
test('元的资料：「配置」里只有人设、规矩、记忆三张卡，没有标签页', async ({ page, yuan }) => {
  await yuan.open(page);
  await openProfile(page);
  await openConfig(page);
  const profile = page.locator('#workspace div.profile[aria-label=元的资料]');
  await expect(profile).toBeVisible();
  const rows = profile.locator('button.profile-card');
  await expect(rows).toHaveCount(3);
  await expect(profile.locator('button.profile-card[data-text="SOUL.md"]')).toBeVisible();
  await expect(profile.locator('button.profile-card[data-text="AGENTS.md"]')).toBeVisible();
  await expect(profile.locator('button.profile-card[data-page=memory]')).toBeVisible();
  await expect(page.locator('#workspace [role=tablist]')).toHaveCount(0);
  await expect(page.locator('#workspace [role=tab]')).toHaveCount(0);
});

test.describe('有两个以上型号', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });
  test('元的模型能在设置里换哪家打头', async ({ page, yuan }) => {
    await yuan.open(page);
    await openOrder(page);
    const other = orderRadios(page).getByRole('radio', { checked: false }).first();
    const label = (await other.getAttribute('aria-label')) ?? '';
    await other.click();
    await expect(orderRadios(page).getByRole('radio', { checked: true })).toHaveAccessibleName(label);
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText(new RegExp(`^${label}`));
  });
});

test('对话头的任务钮：点开右栏在任务面板，再点收起；资料开着时它没按下；右栏里的收起钮能收', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await yuan.open(page);
  await settle(page);
  const board = page.locator('main.board');
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  const close = page.locator('#workspace button[aria-label="收起右栏"]');
  // 收着开始：先点一次收起（刚打开时右栏的状态不定），再验证点开。
  if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click();
  await expect(board).toHaveAttribute('data-workspace', 'closed');
  await toggle.click();
  await expect(board).toHaveAttribute('data-workspace', 'open');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#workspace').getByRole('heading', { name: '任务', exact: true })).toBeVisible();
  await toggle.click();
  await expect(board).toHaveAttribute('data-workspace', 'closed');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await settle(page);
  await page.locator('button.who-main').click();
  await expect(page.locator('button.who-main')).toHaveAttribute('aria-pressed', 'true');
  await expect(board).toHaveAttribute('data-workspace', 'open');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await close.click();
  await expect(board).toHaveAttribute('data-workspace', 'closed');
});

/** 往账里放一张已验收的票，验收时间自己定；返回票号。 */
function seedAccepted(yuan: Yuan, key: string, title: string, acceptedAt: Date): string {
  const db = yuan.ledger.db; const id = `t-day-${key}`; const now = new Date().toISOString(); const at = acceptedAt.toISOString();
  db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,origin_thread_id,created_at,updated_at,accepted_at) VALUES (?,?,'g','ended','done','{}','thr-main',?,?,?)").run(id, title, now, now, at);
  db.prepare("INSERT INTO sessions (id,worker,node_id,created_at) VALUES (?,'fake','mac',?)").run(`ses-${id}`, now);
  db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'fake','mac','completed')").run(`asg-${id}`, id, `ses-${id}`);
  return id;
}

test('任务「全部」页：结束的按天分组；今天默认展开，「更早」默认收着；收了尾的再折在各天的「已完成」里，点开才看到行', async ({ page, yuan }) => {
  const today = seedAccepted(yuan, 'today', '今天收尾', new Date());
  const old = seedAccepted(yuan, 'old', '很早收尾', new Date(Date.now() - 5 * 86_400_000));
  await yuan.open(page);
  await dock(page, '任务');
  const pane = page.locator('#workspace');
  await pane.locator('.ws-tabs').getByRole('button', { name: '全部', exact: true }).click();
  const todayGroup = pane.locator('section[data-group="today"][aria-label="今天"]');
  await expect(todayGroup.locator('> h3 button')).toHaveAttribute('aria-expanded', 'true');
  await expect(todayGroup.locator('[data-fold="settled"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(todayGroup.locator(`[data-row-task="${today}"]`)).toHaveCount(0);
  await todayGroup.locator('[data-fold="settled"]').click();
  await expect(todayGroup.locator(`[data-row-task="${today}"]`)).toBeVisible();
  const earlier = pane.locator('section[data-group="ended"][aria-label="更早"]');
  const fold = earlier.locator('> h3 button');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(earlier.locator(`[data-row-task="${old}"]`)).toHaveCount(0);
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await earlier.locator('[data-fold="settled"]').click();
  await expect(earlier.locator(`[data-row-task="${old}"]`)).toBeVisible();
  // 「今天」页只列今天结束的；收了尾的折在「已完成」里，默认收着。
  await pane.locator('.ws-tabs').getByRole('button', { name: '今天', exact: true }).click();
  const settled = pane.locator('section[data-group="today"] [data-fold="settled"]');
  await expect(settled).toHaveAttribute('aria-expanded', 'false');
  await expect(pane.locator(`[data-row-task="${today}"]`)).toHaveCount(0);
  await settled.click();
  await expect(pane.locator(`[data-row-task="${today}"]`)).toBeVisible();
  await expect(pane.locator(`[data-row-task="${old}"]`)).toHaveCount(0);
});

test('左栏底部没有「发现」', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(page.locator('nav.side').getByRole('button', { name: '发现' })).toHaveCount(0);
  await expect(page.locator('nav.side div.side-dock button.dock-btn')).toHaveCount(1);
});

test('技能提议：有待确认的技能时「等你」里有一行，点它落到 设置·技能', async ({ page, yuan }) => {
  const folder = join(yuan.data, 'skills', '.pending', 'weekly-recap');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: weekly-recap\ndescription: 每周一汇总上周做了什么\nauthor: yuan\ncreated: ${new Date().toISOString()}\n---\n每周一把上周的任务按项目归好，给我一段话。\n`);
  await yuan.open(page);
  await dock(page, '任务');
  const row = page.locator('button.ws-row[data-row-skills]');
  await expect(row).toBeVisible({ timeout: 15000 });
  await expect(row).toContainText('技能提议');
  await row.click();
  await expect(page.locator('#settings')).toBeVisible();
  await expect(sectionOf(page, 'skills')).toBeVisible();
  await expect(sectionOf(page, 'skills')).toContainText('weekly-recap');
});

test('断开的渠道：点那一行落到设置里这个渠道自己的页', async ({ page, yuan }) => {
  // 先连上再掉线：没连过的渠道掉不掉线看板不一定报。
  yuan.channels.telegram.bindOwner('@banz');
  yuan.channels.telegram.setState({ state: 'connected' });
  await yuan.open(page);
  yuan.channels.telegram.setState({ state: 'disconnected', error: '连不上' });
  await expect(page.locator('button.head-toggle[aria-label="任务"] .unread-dot[aria-label=需要你]')).toBeVisible({ timeout: 15000 });
  await dock(page, '任务');
  const row = page.locator('#workspace button[data-row-channel]');
  await expect(row).toHaveCount(1, { timeout: 15000 });
  await row.click();
  await expect(page.locator('#settings')).toBeVisible();
  const detail = page.locator('#settings section.channel-detail[data-channel=telegram]');
  await expect(detail).toBeVisible();
  await expect(detail).toHaveAttribute('data-state', 'disconnected');
  await expect(page.locator('#workspace section.channel-detail')).toHaveCount(0);
});
