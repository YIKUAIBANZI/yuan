import type { Locator, Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';

// 元的头像：状态写在根元素的 data-avatar-state 上，名字下面那行小字说同一件事；这里逐个状态把它逼出来。
const headAvatar = (page: Page) => page.locator('button.who-main .yuan-av');
const state = (page: Page) => headAvatar(page).getAttribute('data-avatar-state');
const WORDS = {
  connecting: '服务已断开', idle: '待命中', working: '工作中', waiting_for_subagents: '等待工人交付', making_something: '正在撰写', milestone_level_up: '已完成',
} as const;
// 头像的样子和那行小字要同一刻对上，所以放在一个定位里等。
const expectState = (page: Page, want: keyof typeof WORDS, timeout = 15000) =>
  expect(page.locator(`button.who-main:has(.yuan-av[data-avatar-state="${want}"]) .who-status`)).toHaveText(WORDS[want], { timeout });

/** 夹具默认的工人（slow-cancel）一直不收工：派一件进去，元回完话。 */
async function dispatchSlow(page: Page, yuan: Yuan, title = '慢任务') {
  const id = await yuan.dispatch(page, title);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '任务已经记下' })).toBeVisible({ timeout: 20000 });
  return id;
}

test('进门后对话头是 idle 且在动；左栏那一行是定格', async ({ page, yuan }) => {
  await yuan.open(page);
  await expectState(page, 'idle');
  const pose = (at: Locator) => at.locator('[data-p="body"]').getAttribute('transform');
  const row = page.locator('nav.side .yuan-av-id');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-avatar-state', 'idle');
  const [head, still] = [await pose(headAvatar(page)), await pose(row)];
  await expect.poll(() => pose(headAvatar(page))).not.toBe(head);
  expect(await pose(row)).toBe(still);
});

test('开了减少动效：头像是定格的那张脸，状态照样换', async ({ page, yuan }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  await expectState(page, 'idle');
  const body = headAvatar(page).locator('[data-p="body"]');
  const pose = await body.getAttribute('transform');
  await page.waitForTimeout(500);
  expect(await body.getAttribute('transform')).toBe(pose);
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  await expect(headAvatar(page).locator('[data-f="waiting"]')).toBeVisible();
});

test('配对门上的头像也在', async ({ page, yuan }) => {
  await page.goto(`http://yuan.localhost:${yuan.proxy.port}/`);
  await expect(page.locator('main.gate .yuan-av-xl')).toHaveAttribute('data-avatar-state', 'idle');
  await expect(page.locator('main.gate .yuan-av-xl svg.look')).toBeVisible();
});

test('这一轮在跑是 working，回完回到 idle', async ({ page, yuan }) => {
  await yuan.open(page);
  await expectState(page, 'idle');
  const gate = createGate();
  yuan.llm.plan.push({ text: '好的', pauseAfterChars: 1, gate }, { text: '好的' });
  await yuan.send(page, '随便聊一句');
  try { await expectState(page, 'working'); } finally { gate.release(); }
  await expectState(page, 'idle', 20000);
});

test('派了慢任务、元回完话：waiting_for_subagents', async ({ page, yuan }) => {
  await yuan.open(page);
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  await expect(page.locator('nav.side .yuan-av-id')).toHaveAttribute('data-avatar-state', 'waiting_for_subagents');
});

test('元这一轮在写文件：making_something', async ({ page, yuan }) => {
  await yuan.open(page);
  // 写到一根没人读的管道上：write_file 卡在打开，这一步一直是「在做」，读开了才放行。
  const fifo = join(yuan.data, 'workspace', 'making.pipe');
  execFileSync('mkfifo', [fifo]);
  yuan.llm.plan.push({ toolCalls: [{ name: 'write_file', arguments: { path: fifo, content: '内容' } }] }, { text: '写好了' });
  await yuan.send(page, '写个文件');
  await expectState(page, 'making_something');
  spawn('cat', [fifo], { stdio: 'ignore' }).unref();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '写好了' })).toBeVisible({ timeout: 20000 });
  await expectState(page, 'idle', 20000);
});

test.describe('任务做完', () => {
  // 没仓库的任务：工人交出文件，结局是 done；带仓库的任务收工是 end，不庆祝。
  test.use({ workerScene: 'plain-doc' });
  test('实时做完一件：milestone_level_up，约 8 秒后回到原状态', async ({ page, yuan }) => {
    await yuan.open(page);
    await expectState(page, 'idle');
    const gate = createGate();
    yuan.llm.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '调研插话机制', goal: '写一份调研', worker: 'claude-code' } }], pauseAfterChars: 1, text: '记', gate }, { text: '任务已经记下' });
    await yuan.send(page, '派任务 调研插话机制');
    gate.release();
    await expectState(page, 'milestone_level_up', 40000);
    await expect.poll(() => state(page), { timeout: 12000 }).not.toBe('milestone_level_up');
    await expectState(page, 'idle');
  });
});

test('连接断开是 connecting，连回来回到原状态', async ({ page, yuan }) => {
  await yuan.open(page);
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  yuan.proxy.cut();
  await expectState(page, 'connecting');
  yuan.proxy.restore();
  await expectState(page, 'waiting_for_subagents', 20000);
});

test('给元换头像：挑形状和颜色，左栏和对话头一起换，刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  await page.getByRole('button', { name: '换头像' }).click();
  await expect(page.getByRole('radio', { name: '旋钮' })).toHaveAttribute('aria-checked', 'true');
  // 存得慢时接着挑颜色，刚挑的形状不能丢。
  await page.route('**/api/settings/look', async route => { await new Promise(done => setTimeout(done, 500)); await route.continue(); });
  await page.getByRole('radio', { name: '信封' }).click();
  await page.getByRole('radio', { name: '玫瑰' }).click();
  const worn = page.locator('.yuan-av svg.look[data-shape="flap"][data-tint="rose"]');
  await expect(worn).toHaveCount(2);
  await page.reload();
  await expect(worn).toHaveCount(2);
});

test('给元换成悬着的整机：影子跟着动，符号画在圈外', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  await page.getByRole('button', { name: '换头像' }).click();
  for (const name of ['主屏', '取景器', '终端', '传呼机']) {
    await page.getByRole('radio', { name }).click();
    await expect(page.getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true');
    await expect(headAvatar(page).locator('[data-p="shade"]')).toBeVisible();
  }
  const worn = page.locator('.yuan-av svg.look[data-shape="pager"]');
  await expect(worn).toHaveCount(2);
  const shade = headAvatar(page).locator('[data-p="shade"]');
  const before = await shade.getAttribute('transform');
  await expect.poll(() => shade.getAttribute('transform')).not.toBe(before);
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  await expect(headAvatar(page).locator('[data-p="mark-ask"]')).toBeVisible();
  await page.reload();
  await expect(worn).toHaveCount(2);
});

test('给元用自己的图：裁成方块存下，有状态时挂小牌子；打不开的图说一声', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  await page.getByRole('button', { name: '换头像' }).click();
  const file = page.getByLabel('头像图片');
  await file.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('不是图') });
  await expect(page.locator('.look-page [role="alert"]')).toHaveText('无法打开这张图片');
  // 一张 300×200 的图，交上去应该是方的。
  const picture = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 200; const g = c.getContext('2d') as CanvasRenderingContext2D; g.fillStyle = 'teal'; g.fillRect(0, 0, 300, 200); return c.toDataURL('image/png').split(',')[1] as string; });
  await file.setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
  const own = page.locator('.yuan-av svg.look[data-shape="image"] image');
  await expect(own).toHaveCount(2);
  await expect(page.locator('.look-page [role="alert"]')).toHaveCount(0);
  const href = await own.first().getAttribute('href');
  expect(await page.evaluate(async src => { const img = new Image(); img.src = src as string; await img.decode(); return [img.naturalWidth, img.naturalHeight]; }, href)).toEqual([512, 512]);
  const badge = headAvatar(page).locator('.look-badge');
  await expect(badge).toBeHidden();
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  await expect(badge).toBeVisible();
});

test('连点三下会晕：眼睛是两个看得清的螺旋，不糊成一坨', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  await page.getByRole('button', { name: '换头像' }).click();
  const big = page.locator('.look-stage svg.look');
  for (let i = 0; i < 3; i++) await big.dispatchEvent('pointerdown');
  await expect(big).toHaveAttribute('data-face', 'dizzy');
  // 沿线取点：隔了一段路又挨近的两点就是相邻的两圈，它们之间减去线宽是留白。
  const gaps = await big.locator('[data-p="swirl"]').evaluateAll(els => els.map(el => {
    const path = el as SVGPathElement;
    const at = Array.from({ length: Math.floor(path.getTotalLength() * 4) }, (_, i) => path.getPointAtLength(i / 4));
    let near = Infinity;
    at.forEach((a, i) => at.slice(i + 32).forEach(b => { near = Math.min(near, Math.hypot(a.x - b.x, a.y - b.y)); }));
    return near - parseFloat(getComputedStyle(path).strokeWidth);
  }));
  expect(gaps).toHaveLength(2);
  for (const gap of gaps) expect(gap).toBeGreaterThan(.5);
});

test('给 bot 换头像只动它自己', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.evaluate(async () => { for (const name of ['记账', '查资料']) await fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, role: '岗位' }) }); });
  const face = (name: string) => page.locator('nav.side .side-row', { hasText: name }).locator('svg.look');
  await expect(face('查资料')).toBeVisible();
  const other = await face('查资料').getAttribute('data-tint');
  await face('记账').click();
  await expect(page.locator('button.who-main')).toContainText('记账');
  const change = page.getByRole('button', { name: '换头像' });
  if (!await change.isVisible()) await page.locator('button.who-main').click();
  await change.click();
  await page.getByRole('radio', { name: '信封' }).click();
  await page.getByRole('radio', { name: '奶黄' }).click();
  await expect(page.locator('button.who-main svg.look')).toHaveAttribute('data-shape', 'flap');
  await expect(face('记账')).toHaveAttribute('data-tint', 'butter');
  await expect(face('查资料')).toHaveAttribute('data-tint', other as string);
  await expect(page.locator('nav.side .yuan-av-id svg.look')).toHaveAttribute('data-shape', 'knobs');
});

test('刷新页面后状态不变：慢任务在跑时刷新仍是 waiting_for_subagents', async ({ page, yuan }) => {
  await yuan.open(page);
  await dispatchSlow(page, yuan);
  await expectState(page, 'waiting_for_subagents', 20000);
  await page.reload();
  await expect(page.getByRole('combobox', { name: '写给元的消息', exact: true })).toBeVisible();
  await expectState(page, 'waiting_for_subagents', 20000);
});

test('界面上没有可见的「需要你」，也没有进度卡', async ({ page, yuan }) => {
  await yuan.open(page);
  // 夹具里有三张待处理的卡：提问、告警、审批。
  await expect(page.locator('.composer-dock')).toBeVisible();
  const visible = () => page.evaluate(() => document.body.innerText);
  expect(await visible()).not.toContain('需要你');
  await page.locator('.chat-head button.head-toggle[aria-label="任务"]').click();
  await expect(page.locator('#workspace .ws-groups').first()).toBeVisible();
  expect(await visible()).not.toContain('需要你');
  await page.locator('button.who-main').click();
  expect(await visible()).not.toContain('需要你');
  await expect(page.locator('.progress, .progress-wrap')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看进度' })).toHaveCount(0);
  await expect(page.locator('.profile-sub')).toHaveCount(0);
});

test('对话头名字下面是状态小字，没有箭头', async ({ page, yuan }) => {
  await yuan.open(page);
  await expectState(page, 'idle');
  await expect(page.locator('button.who-main .who-name svg')).toHaveCount(0);
  await expect(page.locator('button.who-main .who-status svg')).toHaveCount(1);
});
