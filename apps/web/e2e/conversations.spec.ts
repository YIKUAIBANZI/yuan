// 左栏对话列表、旁聊、和本机 agent 的直连对话（q543、q544）。
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openModels } from './shared.ts';

const SHOTS = join(homedir(), 'runs/yuan/1203-conversations/shots');
const mod = (key: string) => `ControlOrMeta+${key}`;

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const rowOf = (page: Page, title: string | RegExp) => side(page).locator('button.side-row[data-conv]').filter({ hasText: title });
const subRows = (page: Page) => side(page).locator('ul.side-subs button.side-row');
const plusBtn = (page: Page) => side(page).getByRole('button', { name: '旁聊', exact: true });
const plusMenu = (page: Page) => page.locator('#side-plus-menu');
const lower = (page: Page) => side(page).locator('section.side-lower');
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');

/** 在当前对话里发一句。 */
async function say(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
/** 点哪一行的「⋯」菜单里的哪一项。 */
async function rowMenu(page: Page, row: Locator, item: string) {
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
/** 左栏点加号开旁聊。 */
async function newSide(page: Page) {
  const before = await subRows(page).count();
  await plusBtn(page).click();
  await expect(subRows(page)).toHaveCount(before + 1);
}
/** 新建直连对话：挑 Hermes 和一个假的文件夹，创建。返回文件夹名。 */
async function newDirect(page: Page, yuan: Yuan, agent = 'Hermes') {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-e2e-proj-'));
  yuan.mac.folders.pick = async () => dir;
  await plusBtn(page).click({ button: 'right' });
  await plusMenu(page).getByRole('menuitem', { name: '新建对话', exact: true }).click();
  const card = page.locator('#new-conversation');
  await expect(card).toBeVisible();
  await card.getByRole('radio', { name: new RegExp(agent) }).click();
  await card.locator('.new-conv-folder').click();
  await expect(card.getByRole('button', { name: '创建', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
  return dir.split('/').at(-1) ?? dir;
}

async function shot(page: Page, name: string, scheme: 'light' | 'dark' = 'light') {
  mkdirSync(SHOTS, { recursive: true });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.emulateMedia({ colorScheme: scheme });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}${scheme === 'dark' ? '-dark' : ''}.png`) });
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('1 左栏：第一行是元，没有工人组，没有直连时不画「对话」，旁聊钮在搜索框右边', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(plusBtn(page)).toBeVisible();
  await expect(side(page).locator('button.side-row').first()).toHaveClass(/side-yuan/);
  await expect(side(page).getByText('工人', { exact: true })).toHaveCount(0);
  await expect(lower(page)).toHaveCount(0);
  const s = await side(page).locator('.side-search').boundingBox();
  const p = await plusBtn(page).boundingBox();
  if (!s || !p) throw new Error('没量到搜索框或旁聊钮');
  expect(p.x).toBeGreaterThan(s.x + s.width - 1);
  await shot(page, '01-左栏-只有元');
});

test('2 ＋开旁聊：挂在元下、自动切过去、输入框有焦点；回复留在旁聊，标题取首句；主线干净', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '旁聊里的回复：收到。' });
  await plusBtn(page).click();
  await expect(subRows(page)).toHaveCount(1);
  await expect(plusMenu(page)).toBeHidden();
  await expect(subRows(page).first()).toHaveAttribute('aria-current', 'page');
  await expect(box(page)).toBeFocused();
  await say(page, '帮我想想周末去哪里玩');
  await expect(log(page)).toContainText('旁聊里的回复：收到。');
  await expect(subRows(page).first()).toContainText('帮我想想周末去哪里玩');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).not.toContainText('帮我想想周末去哪里玩');
  await expect(log(page)).not.toContainText('旁聊里的回复');
});

test('3 折叠：旁聊收起带个数，展开恢复，刷新后保持，切到收着的旁聊时自动展开', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await say(page, '第一条旁聊');
  await newSide(page);
  await say(page, '第二条旁聊');
  const fold = side(page).locator('.side-fold');
  await yuanRow(page).click();
  await fold.click();
  await expect(subRows(page)).toHaveCount(0);
  await expect(fold).toContainText('2');
  await fold.click();
  await expect(subRows(page)).toHaveCount(2);
  await fold.click();
  await page.reload();
  await expect(yuanRow(page)).toBeVisible();
  await expect(subRows(page)).toHaveCount(0);
  await expect(side(page).locator('.side-fold')).toContainText('2');
  // 收起时选中其中一条（⌘N 新开）要自动展开
  await page.keyboard.press(mod('n'));
  await expect(subRows(page).first()).toBeVisible();
  await shot(page, '03-旁聊-收起').catch(() => undefined);
});

test('3a 看着旁聊点收起：收得住，上一级那行代它亮着；刷新还收着；切到别的旁聊才展开', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await say(page, '第一条旁聊');
  await newSide(page);
  await say(page, '第二条旁聊');
  await expect(yuanRow(page)).not.toHaveAttribute('aria-current');
  const fold = side(page).locator('.side-fold');
  await fold.click();
  // 原来的毛病是收起一帧又弹开：等它落定再数，不然会数到那一帧。
  await page.waitForTimeout(400);
  expect(await subRows(page).count()).toBe(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'true');
  await expect(log(page)).toContainText('第二条旁聊');
  await shot(page, '03-旁聊-看着它收起');
  await shot(page, '03-旁聊-看着它收起', 'dark');
  await page.reload();
  await expect(log(page)).toContainText('第二条旁聊');
  await page.waitForTimeout(400);
  expect(await subRows(page).count()).toBe(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press(mod('n'));
  await expect(subRows(page)).toHaveCount(3);
  await expect(yuanRow(page)).not.toHaveAttribute('aria-current');
});

test('3c 折叠钮不挤这一行：时间贴右缘；折着小签常在，展开着停上去才出箭头', async ({ page, yuan }) => {
  await yuan.open(page);
  const time = yuanRow(page).locator('.side-row-time');
  const right = async (l: Locator) => { const b = await l.boundingBox(); if (!b) throw new Error('没量到'); return b.x + b.width; };
  const alone = await right(time);
  await newSide(page);
  await say(page, '第一条旁聊');
  const fold = side(page).locator('.side-fold');
  await page.mouse.move(900, 500);
  await expect(fold).toHaveCSS('opacity', '0');
  expect(await right(time)).toBeCloseTo(alone, 0);
  await yuanRow(page).hover();
  await expect(fold).toHaveCSS('opacity', '1');
  await fold.click();
  await page.mouse.move(900, 500);
  await expect(fold).toHaveCSS('opacity', '1');
  expect(await right(time)).toBeCloseTo(alone, 0);
  expect(await right(fold)).toBeCloseTo(alone, 0);
});

test('3b 收起的状态拍一张', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await say(page, '第一条旁聊');
  await newSide(page);
  await say(page, '第二条旁聊');
  await yuanRow(page).click();
  await side(page).locator('.side-fold').click();
  await expect(subRows(page)).toHaveCount(0);
  await shot(page, '03-旁聊-收起');
});

test('4 主线卡住时旁聊照常收发', async ({ page, yuan }) => {
  await yuan.open(page);
  const gate = createGate();
  yuan.llm.plan.push({ text: '主线慢慢回', gate });
  await say(page, '主线问题');
  await newSide(page);
  yuan.llm.plan.push({ text: '旁聊先答了。' });
  await say(page, '旁聊问题');
  await expect(log(page)).toContainText('旁聊先答了。');
  gate.release();
  await yuanRow(page).click();
  await expect(log(page)).toContainText('主线慢慢回');
});

test('5 悬停＋出菜单在右边；移进框不收、移远收起；点「新建对话」开卡；右键两处同一份；⌘N 旁聊；⇧⌘N 新建对话卡', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.mac.folders.pick = async () => null;
  await plusBtn(page).hover();
  const items = plusMenu(page).getByRole('menuitem');
  await expect(items).toHaveText(['旁聊', '新建对话', '新建 bot']);
  const plus = await plusBtn(page).boundingBox();
  const menu = await plusMenu(page).boundingBox();
  if (!plus || !menu) throw new Error('没量到旁聊钮或菜单');
  expect(menu.x).toBeGreaterThanOrEqual(plus.x + plus.width);
  expect(Math.abs(menu.y - plus.y)).toBeLessThanOrEqual(6);
  await shot(page, '04-加号菜单');
  await items.first().hover();
  await expect(plusMenu(page)).toBeVisible();
  await page.mouse.move(1400, 880);
  await expect(plusMenu(page)).toBeHidden();
  await plusBtn(page).hover();
  await items.filter({ hasText: '新建对话' }).click();
  await expect(page.locator('#new-conversation')).toBeVisible();
  await page.locator('#new-conversation').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('#new-conversation')).toBeHidden();
  await plusBtn(page).click({ button: 'right' });
  await expect(items).toHaveText(['旁聊', '新建对话', '新建 bot']);
  const right = await plusMenu(page).boundingBox();
  if (!right) throw new Error('没量到菜单');
  expect(right.x).toBeGreaterThanOrEqual(plus.x + plus.width);
  await page.keyboard.press('Escape');
  await expect(plusMenu(page)).toBeHidden();
  await side(page).locator('.side-list').click({ button: 'right', position: { x: 100, y: 500 } });
  await expect(items).toHaveText(['旁聊', '新建对话', '新建 bot']);
  const blank = await plusMenu(page).boundingBox();
  if (!blank) throw new Error('没量到菜单');
  expect(blank.x).toBeGreaterThanOrEqual(plus.x + plus.width);
  await page.keyboard.press('Escape');
  await page.keyboard.press(mod('n'));
  await expect(subRows(page)).toHaveCount(1);
  await page.keyboard.press(mod('Shift+n'));
  await expect(page.locator('#new-conversation')).toBeVisible();
  await expect(page.locator('#new-conversation .new-conv-folder')).toBeFocused();
  await shot(page, '05-新建对话卡');
});

test.describe('直连对话', () => {
  test.use({ workerScene: 'message:这是 fake agent 的回复。' });

  test('6 新建：「对话」出现在下区，自动切过去；头部两行；回复和步骤留在里面，主线干净', async ({ page, yuan }) => {
    await yuan.open(page);
    const folder = await newDirect(page, yuan);
    await expect(lower(page)).toBeVisible();
    await expect(lower(page).locator('button.side-row')).toHaveCount(1);
    await expect(lower(page).locator('button.side-row')).toHaveAttribute('aria-current', 'page');
    const head = page.locator('.chat-head');
    await expect(head).toContainText(folder);
    await expect(head).not.toContainText(`Hermes · ${folder}`);
    await say(page, '看看 README');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    await expect(log(page)).toContainText('README.md');
    await expect(head).toContainText(`Hermes · ${folder}`);
    await shot(page, '06-直连对话-在下区');
    await shot(page, '06-直连对话-在下区', 'dark');
    await yuanRow(page).click();
    await expect(log(page)).not.toContainText('这是 fake agent 的回复。');
    await expect(log(page)).not.toContainText('看看 README');
  });

  test('7 行菜单：改名 Enter/Esc；固定到上面、放回下面；Alt+↑↓；拖到上区', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    const lowRow = () => lower(page).locator('button.side-row');
    await expect(lowRow()).toHaveCount(1);
    const id = await lowRow().getAttribute('data-conv');
    const row = page.locator(`button.side-row[data-conv="${id}"]`);
    await row.hover();
    await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
    await shot(page, '08-行菜单');
    await page.getByRole('menuitem', { name: '改名', exact: true }).click();
    const input = side(page).getByLabel('新名字');
    await input.fill('取消的名字');
    await input.press('Escape');
    await expect(row).not.toContainText('取消的名字');
    await rowMenu(page, row, '改名');
    await side(page).getByLabel('新名字').fill('项目甲');
    await side(page).getByLabel('新名字').press('Enter');
    await expect(row).toContainText('项目甲');
    // 固定
    await rowMenu(page, row, '固定到上面');
    await expect(lower(page)).toHaveCount(0);
    await expect(side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row')).toHaveCount(1);
    await rowMenu(page, row, '放回下面');
    await expect(lowRow()).toHaveCount(1);
    // 键盘
    await row.focus();
    await page.keyboard.press('Alt+ArrowUp');
    await expect(side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row')).toHaveCount(1);
    // 换了一区那一行是重新挂上的，焦点下一帧才追过去；追到了才能接着挪。
    await expect(row).toBeFocused();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(lowRow()).toHaveCount(1);
    await expect(row).toBeFocused();
    // 拖
    const from = await row.boundingBox();
    const to = await yuanRow(page).boundingBox();
    if (!from || !to) throw new Error('没量到行');
    await page.mouse.move(from.x + 60, from.y + from.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + 60, from.y + from.height / 2 + (to.y + to.height + 10 - from.y - from.height / 2) * i / 12);
    await page.mouse.up();
    await expect(side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row')).toHaveCount(1);
  });

  test('7b 固定在上区、带一条旁聊的截图；看着旁聊收起也收得住', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    const row = lower(page).locator('button.side-row');
    await say(page, '先说一句');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    await rowMenu(page, row, '固定到上面');
    // 在直连对话下开一条旁聊
    await plusBtn(page).click();
    await expect(side(page).locator('ul.side-subs button.side-row')).toHaveCount(1);
    await shot(page, '07-直连对话-固定到上区-带一条旁聊');
    // 看着这条旁聊收起：收得住，直连那行代它亮着；点那行就是回到直连对话。
    const direct = side(page).locator('.side-item[data-kind="agent"] > button.side-row');
    await side(page).locator('.side-fold').click();
    await page.waitForTimeout(400);
    expect(await subRows(page).count()).toBe(0);
    await expect(direct).toHaveAttribute('aria-current', 'true');
    await direct.click();
    await expect(direct).toHaveAttribute('aria-current', 'page');
    expect(await subRows(page).count()).toBe(0);
  });

  test('9 未读：别处来新内容，行上有点，点开消掉', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    const row = lower(page).locator('button.side-row');
    // 扣住发出去的那一句，切到元以后再放行；不扣就是和假 agent 的回话抢先后
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route('**/api/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await held;
      await route.continue();
    });
    await say(page, '去干活');
    await yuanRow(page).click();
    await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
    release();
    await expect(row.locator('.side-dot[aria-label="有新内容"]')).toBeVisible();
    await row.click();
    await expect(row.locator('.side-dot')).toHaveCount(0);
  });

  test('10 搜索：打一段标题过滤出对话，Enter 打开', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    const id = await lower(page).locator('button.side-row').getAttribute('data-conv');
    await yuanRow(page).click();
    const search = page.locator('#side-search');
    await search.fill('Herm');
    await expect(side(page).locator('.side-hit').first()).toContainText('Hermes');
    await search.press('Enter');
    await expect(page.locator('.chat-head')).toContainText('Hermes');
    expect(id).toBeTruthy();
  });

  // 型号清单来自 core 的 brainCatalog（Claude/Codex 的 SDK），不是 agent 自己报的；夹具里 Hermes 列不出型号。
  test('11a 没有型号可选时不画胶囊', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    await say(page, '先说一句');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    await expect(page.locator('form.composer .capsule')).toHaveCount(0);
  });
  test.skip('11b 两个以上型号时能开能换、刷新后还在', async () => {
    // 夹具里没有能列出型号的直连 agent：型号来自 brainCatalog，fake ACP 的 configOptions 不进这条路。
  });
});

test.describe('停', () => {
  test('13 直连对话点停：这一轮以「停了这一轮。」收尾', async ({ page, yuan }) => {
    await yuan.open(page);
    await newDirect(page, yuan);
    await say(page, '一直跑');
    const stop = page.locator('form.composer').getByRole('button', { name: '停', exact: true });
    await expect(stop).toBeVisible();
    await stop.click();
    await expect(log(page)).toContainText('停了这一轮。');
  });

  // 要批准这一步由 core 测过，这里只看卡摆没摆在这条对话里，所以往 /api/brain 里塞一张。
  test('13b 直连对话里要批准：卡就在这条对话的输入框上面', async ({ page, yuan }) => {
    await yuan.open(page);
    const dir = await newDirect(page, yuan);
    const real = await page.evaluate(async () => (await fetch('/api/brain')).json() as Promise<object>);
    await page.route('**/api/bootstrap?*', route => route.fulfill({ json: {} }));
    await page.route('**/api/brain', route => route.fulfill({ json: { ...real, permits: [{ id: 'D1', short_code: 'D1', brain: 'claude-code', channel: 'web', verb: '跑命令', detail: 'git push origin main', created_at: new Date().toISOString() }] } }));
    await page.reload();
    await expect(rowOf(page, dir)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.composer-dock').getByRole('alert', { name: 'claude-code要跑命令' })).toBeVisible();
  });
});

test('8 归档旁聊：二次确认；回到元；说过话的旁聊在主线留灰字，没说过的不留', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '嗯，这个想法不错。' });
  await newSide(page);
  await say(page, '这是一个值得归档的想法');
  await expect(log(page)).toContainText('嗯，这个想法不错。');
  const talked = rowOf(page, '这是一个值得归档的想法');
  const more = (r: Locator) => r.locator('xpath=following-sibling::button[contains(@class,"side-more")]');
  await talked.hover();
  await more(talked).click();
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '确认归档', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(rowOf(page, '这是一个值得归档的想法')).toHaveCount(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  const grey = log(page).locator('p.chat-sys', { hasText: '旁聊「' });
  await expect(grey).toHaveCount(1);
  await expect(grey).toContainText('这是一个值得归档的想法');
  await shot(page, '09-归档后主线的灰字');
  // 剩下那条空旁聊，没说过话：归档不留灰字
  await newSide(page);
  const empty = subRows(page).first();
  await empty.hover();
  await more(empty).click();
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(subRows(page)).toHaveCount(0);
  await expect(log(page).locator('p.chat-sys', { hasText: '旁聊「' })).toHaveCount(1);
});

test('14 空旁聊自动归档：没说话也没草稿，切走就消失，主线没有灰字；有草稿的留着', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await yuanRow(page).click();
  await expect(subRows(page)).toHaveCount(0);
  await expect(log(page).locator('p.chat-sys', { hasText: '旁聊「' })).toHaveCount(0);
  await newSide(page);
  await box(page).fill('写了一半还没发');
  await yuanRow(page).click();
  await expect(subRows(page)).toHaveCount(1);
});

test('14b 空旁聊：切到外部 AI 那几行也收掉，关掉那页回到元；有草稿的留着', async ({ page, yuan }) => {
  await yuan.open(page);
  const dots = side(page).getByText('ChatGPT dots');
  await newSide(page);
  await dots.click();
  await expect(subRows(page)).toHaveCount(0);
  await expect(page.locator('.bridge')).toBeVisible();
  // 右栏开着时 Esc 先归右栏，收起它再按。
  await page.keyboard.press(mod('\\'));
  await page.keyboard.press('Escape');
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await newSide(page);
  await box(page).fill('写了一半还没发');
  await dots.click();
  await expect(page.locator('.bridge')).toBeVisible();
  await subRows(page).first().click();
  await expect(box(page)).toHaveValue('写了一半还没发');
});

test('14c 有草稿的旁聊：切走再刷新还在，字也在；只挂了文件也算草稿；清空再切走才收掉', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await box(page).fill('写了一半还没发');
  await yuanRow(page).click();
  await page.reload();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(subRows(page)).toHaveCount(1);
  // 收掉是读到列表之后的事：等一下再看它还在不在。
  await page.waitForTimeout(1000);
  await subRows(page).first().click();
  await expect(box(page)).toHaveValue('写了一半还没发');
  await box(page).fill('');
  await page.locator('form.composer input[type=file]').setInputFiles({ name: '便条.txt', mimeType: 'text/plain', buffer: Buffer.from('便条') });
  await expect(page.locator('form.composer')).toContainText('便条.txt');
  await yuanRow(page).click();
  await page.waitForTimeout(1000);
  await subRows(page).first().click();
  await expect(page.locator('form.composer')).toContainText('便条.txt');
  await page.locator('form.composer').getByRole('button', { name: '移除便条.txt' }).click();
  await yuanRow(page).click();
  await expect(subRows(page)).toHaveCount(0);
});

test('2b 截图：两条旁聊，选中的有一来一回（日夜）', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '周末可以去西湖走走，人少的时候最舒服。' });
  await newSide(page);
  await say(page, '帮我想想周末去哪里玩');
  await expect(log(page)).toContainText('西湖');
  await yuanRow(page).click();
  await newSide(page);
  await say(page, '再想想晚饭吃什么');
  await rowOf(page, '帮我想想周末去哪里玩').click();
  await expect(log(page)).toContainText('西湖');
  await shot(page, '02-旁聊-两条挂在元下面-选中一条');
  await shot(page, '02-旁聊-两条挂在元下面-选中一条', 'dark');
});

test('12 旧 core：/api/conversations 404 时只有元一行，没有旁聊钮，照常发消息', async ({ page, yuan }) => {
  await page.route('**/api/conversations', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  // 旧 core 也没有首屏合着要的那个接口。
  await page.route('**/api/bootstrap*', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  await yuan.open(page);
  await expect(yuanRow(page)).toBeVisible();
  await expect(plusBtn(page)).toHaveCount(0);
  await expect(side(page).locator('button.side-row')).toHaveCount(1);
  yuan.llm.plan.push({ text: '旧 core 也能回。' });
  await say(page, '你好');
  await expect(log(page)).toContainText('旧 core 也能回。');
});

test('10b 设置 → 模型：工人那一组（截图）', async ({ page, yuan }) => {
  await yuan.open(page);
  await openModels(page);
  await shot(page, '10-设置-模型-工人组');
});

test('元卡底部的任务条：没任务写「暂无任务」，有进行中的写「N 件进行中」，点了打开任务面板', async ({ page, yuan }) => {
  await yuan.open(page);
  const bar = side(page).locator('.chief button.chief-team');
  await expect(bar).toHaveText('暂无任务');
  await yuan.dispatch(page);
  await expect(bar).toHaveText('1 件进行中');
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await bar.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#workspace [data-row-task]')).toBeVisible();
});

test('元的旁聊展开着，指针停在元卡上：时间和等你的角标还在，角标不压住收起钮', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await say(page, '第一条旁聊');
  const signal = yuanRow(page).locator('.signal');
  await expect(signal).toBeVisible();
  await yuanRow(page).hover();
  const fold = side(page).locator('.side-fold');
  await expect(fold).toHaveCSS('opacity', '1');
  await expect(yuanRow(page).locator('.side-row-time')).toBeVisible();
  await expect(signal).toBeVisible();
  await expect.poll(async () => {
    const s = await signal.boundingBox(); const f = await fold.boundingBox();
    return s && f ? s.x + s.width - f.x : Number.NaN;
  }).toBeLessThanOrEqual(0);
});

test('左栏的收起钮、「＋」、设置钮三枚图标在一条竖线上', async ({ page, yuan }) => {
  await yuan.open(page);
  const centers: number[] = [];
  for (const button of [side(page).locator('.side-toggle'), side(page).locator('.side-new'), side(page).getByRole('button', { name: '设置', exact: true })]) {
    const icon = await button.locator('svg').boundingBox();
    if (!icon) throw new Error('没量到图标');
    centers.push(icon.x + icon.width / 2);
  }
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
});
