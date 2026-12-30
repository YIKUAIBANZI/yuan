// bot 的第一步：左栏、新建卡、对话、资料、旁聊、归档，和元应主人的话建 bot（q563、q564、q566）。
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { createSchedule } from '../../core/src/scheduler/store.ts';
import { closeSettings, openConfig, openSettings, sectionOf } from './shared.ts';

const SHOTS = join(homedir(), 'runs/yuan/1204-bots/shots');

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const topRows = (page: Page) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]');
const botRow = (page: Page, name: string) => topRows(page).filter({ hasText: name });
const subRows = (page: Page) => side(page).locator('ul.side-subs button.side-row');
const plusBtn = (page: Page) => side(page).getByRole('button', { name: '旁聊', exact: true });
const plusMenu = (page: Page) => page.locator('#side-plus-menu');
const newBotCard = (page: Page) => page.locator('#new-bot');
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const head = (page: Page) => page.locator('.chat-head');
const whoMain = (page: Page) => page.locator('button.who-main[aria-controls="workspace"]');
const profile = (page: Page, name: string) => page.getByLabel(`${name}的资料`, { exact: true });
const rowOfPage = (page: Page, key: 'bot-role' | 'bot-skills' | 'bot-worker' | 'bot-folder' | 'bot-schedules' | 'bot-pulse') => page.locator(`[data-page="${key}"]`);
const back = (page: Page) => page.getByRole('button', { name: '返回资料', exact: true });
const lower = (page: Page) => side(page).locator('section.side-lower');

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
async function rowMenu(page: Page, row: Locator, item: string) {
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
async function openNewBot(page: Page) {
  await plusBtn(page).click({ button: 'right' });
  await plusMenu(page).getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  await expect(newBotCard(page)).toBeVisible();
}
/** 新建卡不再问岗位；要岗位说明的用例建好后直接改。 */
const setRole = (page: Page, name: string, role: string) => page.evaluate(async ([n, r]) => {
  const { bots } = await (await fetch('/api/bots')).json() as { bots: { id: string; name: string }[] };
  await fetch(`/api/bots/${bots.find(b => b.name === n)?.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: r }) });
}, [name, role]);
/** 手动建一个 bot（建好人就在它的对话里），再把岗位说明改上。 */
async function makeBot(page: Page, _yuan: Yuan, name: string, role: string) {
  await openNewBot(page);
  // 卡开出来后下一帧才把焦点落到名字上：等它落定再打字，不然后面那格的字会被抢进名字里。
  await expect(newBotCard(page).locator('input[aria-label="名字"]')).toBeFocused();
  await newBotCard(page).locator('input[aria-label="名字"]').fill(name);
  await newBotCard(page).getByRole('button', { name: '创建', exact: true }).click();
  await expect(newBotCard(page)).toBeHidden();
  await expect(botRow(page, name)).toHaveCount(1);
  await expect(botRow(page, name)).toHaveAttribute('aria-current', 'page');
  await setRole(page, name, role);
}
/** 新建直连对话：只建，不依赖它回话。 */
async function newDirect(page: Page, yuan: Yuan) {
  yuan.mac.folders.pick = async () => mkdtempSync(join(tmpdir(), 'yuan-e2e-proj-'));
  await plusBtn(page).click({ button: 'right' });
  await plusMenu(page).getByRole('menuitem', { name: '新建对话', exact: true }).click();
  const card = page.locator('#new-conversation');
  await expect(card).toBeVisible();
  await card.getByRole('radio', { name: /Hermes/ }).click();
  await card.locator('.new-conv-folder').click();
  await expect(card.getByRole('button', { name: '创建', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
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

test('1 手动建：「＋」框三项；只有名字一格，没填不能创建；建好切进它的对话；重名卡里留话不关', async ({ page, yuan }) => {
  // 建好它起一轮先开口。
  yuan.llm.openers = true;
  yuan.llm.plan.push({ text: '我猜你要我查资料，对吗？' });
  await yuan.open(page);
  await plusBtn(page).hover();
  await expect(plusMenu(page).getByRole('menuitem')).toHaveText(['旁聊', '新建对话', '新建 bot']);
  await shot(page, '01-加号框-三项');
  await plusMenu(page).getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const card = newBotCard(page);
  await expect(card).toBeVisible();
  const create = card.getByRole('button', { name: '创建', exact: true });
  await expect(create).toBeDisabled();
  await expect(card.locator('input[aria-label="名字"]')).toBeFocused();
  await expect(card.locator('input, textarea')).toHaveCount(1);
  await card.locator('input[aria-label="名字"]').fill('研究员');
  await expect(create).toBeEnabled();
  await shot(page, '02-新建bot卡');
  await create.click();
  await expect(card).toBeHidden();
  await expect(botRow(page, '研究员')).toHaveCount(1);
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('研究员');
  await expect(head(page)).toContainText('待命中');
  await expect(log(page)).toContainText('我猜你要我查资料，对吗？');
  await expect(box(page)).toHaveAttribute('placeholder', '给研究员发消息');
  await expect(page.locator('form.composer .composer-line')).toBeVisible();
  await expect(page.locator('form.composer .capsule')).toHaveCount(0);
  await shot(page, '03-bot的对话');
  await shot(page, '03-bot的对话', 'dark');
  // 重名：core 那句话摆在卡里，卡不关
  await openNewBot(page);
  await expect(card.locator('input[aria-label="名字"]')).toBeFocused();
  await card.locator('input[aria-label="名字"]').fill('研究员');
  await create.click();
  await expect(card.getByRole('alert')).toContainText('已经有叫「研究员」的了');
  await expect(card).toBeVisible();
  await expect(topRows(page)).toHaveCount(1);
});

test('2 聊：回话落在它的对话里，主线看不到；左栏副行是最后一句；别处来新内容行上有点', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  // 未读：扣住发出去的那一句，切到元以后再放行。时间戳只到秒：过了建它那一秒再放，不然分不出新旧
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  await page.route('**/api/messages', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await held;
    await route.continue();
  });
  yuan.llm.plan.push({ text: '好，我来查这件事。' });
  await say(page, '查一下茶叶的产地');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await page.waitForTimeout(1_100);
  release();
  await expect(botRow(page, '研究员').locator('.side-dot[aria-label="有新内容"]')).toBeVisible();
  await expect(botRow(page, '研究员').locator('.side-row-sub')).toContainText('好，我来查这件事。');
  await expect(log(page)).not.toContainText('查一下茶叶的产地');
  await expect(log(page)).not.toContainText('好，我来查这件事。');
  await botRow(page, '研究员').click();
  await expect(botRow(page, '研究员').locator('.side-dot')).toHaveCount(0);
  await expect(log(page)).toContainText('查一下茶叶的产地');
  await expect(log(page)).toContainText('好，我来查这件事。');
});

test('3 资料：改名、岗位说明、技能、默认工人；换到元的主线资料换成元的，换回来又是 bot 的', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  await whoMain(page).click();
  await expect(whoMain(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(profile(page, '研究员')).toBeVisible();
  await openConfig(page);
  await expect(rowOfPage(page, 'bot-skills')).toContainText('未设置');
  await expect(rowOfPage(page, 'bot-worker')).toContainText('自动选择');
  await shot(page, '04-bot的资料');
  await shot(page, '04-bot的资料', 'dark');
  // 改名
  const name = profile(page, '研究员').locator('input[aria-label="名字"]');
  await name.fill('分析员');
  await name.press('Enter');
  await expect(profile(page, '分析员')).toBeVisible();
  await expect(botRow(page, '分析员')).toHaveCount(1);
  await expect(head(page)).toContainText('分析员');
  await expect(box(page)).toHaveAttribute('placeholder', '给分析员发消息');
  // 岗位说明：失焦就存，回来再进还在
  await rowOfPage(page, 'bot-role').click();
  const role = page.locator('textarea[aria-label="岗位说明"]');
  await expect(role).toHaveValue('查资料，写成一页小结');
  await role.fill('只看财报，写三句话结论');
  await role.blur();
  await back(page).click();
  await rowOfPage(page, 'bot-role').click();
  await expect(role).toHaveValue('只看财报，写三句话结论');
  await back(page).click();
  // 技能：拨开第一个，回来变「1 个」
  await rowOfPage(page, 'bot-skills').click();
  const first = page.locator('li[data-skill]').first();
  await expect(first).toBeVisible();
  await shot(page, '05-技能页');
  const skill = await first.getAttribute('data-skill') as string;
  const sw = first.getByRole('switch');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await back(page).click();
  await expect(rowOfPage(page, 'bot-skills')).toContainText(skill);
  // 先派给：选一个工人
  await rowOfPage(page, 'bot-worker').click();
  const group = page.getByRole('radiogroup', { name: '默认工人', exact: true });
  await expect(group).toBeVisible();
  await expect(group.getByRole('radio').first()).toHaveAccessibleName(/自动选择/);
  await shot(page, '06-默认工人页');
  const worker = group.getByRole('radio').nth(1);
  const workerName = (await worker.locator('.new-conv-agent-name').textContent()) ?? '';
  expect(workerName).not.toBe('');
  await worker.click();
  await expect(worker).toHaveAttribute('aria-checked', 'true');
  await back(page).click();
  await expect(rowOfPage(page, 'bot-worker')).toContainText(workerName);
  // 换到元的主线：右栏是元的资料；换回来又是 bot 的
  await yuanRow(page).click();
  await expect(page.getByLabel('元的资料', { exact: true })).toBeVisible();
  await expect(profile(page, '分析员')).toHaveCount(0);
  await botRow(page, '分析员').click();
  await expect(profile(page, '分析员')).toBeVisible();
  await expect(page.getByLabel('元的资料', { exact: true })).toHaveCount(0);
});

test('3b 资料文件夹：更改后页上和卡上都是新名字，恢复默认后卡上回到「默认」', async ({ page, yuan }) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-e2e-资料-'));
  yuan.mac.folders.pick = async () => dir;
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  await whoMain(page).click();
  await openConfig(page);
  await expect(rowOfPage(page, 'bot-folder')).toContainText('默认');
  await rowOfPage(page, 'bot-folder').click();
  await page.getByRole('button', { name: '更改', exact: true }).click();
  await expect(page.getByRole('region', { name: '资料文件夹', exact: true }).locator('.profile-card-label')).toHaveText(basename(dir));
  await back(page).click();
  await expect(rowOfPage(page, 'bot-folder')).toContainText(basename(dir));
  await rowOfPage(page, 'bot-folder').click();
  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  await expect(page.getByRole('region', { name: '资料文件夹', exact: true }).locator('.profile-card-label')).toHaveText('研究员');
  await back(page).click();
  await expect(rowOfPage(page, 'bot-folder')).toContainText('默认');
});

test('4 左栏规则：行菜单只有改名和归档；上区里能换先后，Alt+↓ 到底就停，不掉到下区', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const row = botRow(page, '研究员');
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await expect(page.getByRole('menuitem')).toHaveText(['改名', '归档']);
  await page.keyboard.press('Escape');
  await newDirect(page, yuan);
  const direct = lower(page).locator('button.side-row');
  await expect(direct).toHaveCount(1);
  await rowMenu(page, direct, '固定到上面');
  await expect(lower(page)).toHaveCount(0);
  await expect(topRows(page)).toHaveCount(2);
  await row.focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(topRows(page)).toHaveText([/研究员/, /Hermes/]);
  await row.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(topRows(page)).toHaveText([/Hermes/, /研究员/]);
  await row.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(topRows(page)).toHaveText([/Hermes/, /研究员/]);
  await expect(lower(page)).toHaveCount(0);
  await expect(topRows(page)).toHaveCount(2);
});

test('5 在 bot 的对话里点「＋」：它下面挂一条旁聊，头上写「旁聊 · 名字」', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  await plusBtn(page).click();
  await expect(subRows(page)).toHaveCount(1);
  await expect(subRows(page).first()).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('旁聊 · 研究员');
  await expect(box(page)).toBeFocused();
});

test('6 归档和恢复：点两下归档，回到元的主线；设置 → 归档里有它，恢复后左栏又有了', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  await rowMenu(page, botRow(page, '研究员'), '归档');
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(botRow(page, '研究员')).toHaveCount(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await openSettings(page, 'archive');
  const item = sectionOf(page, 'archive').locator('li.cat[data-kind="bot"]');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('研究员');
  await shot(page, '08-归档页里的bot');
  await item.getByRole('button', { name: '恢复 研究员', exact: true }).click();
  await expect(item).toHaveCount(0);
  await closeSettings(page);
  await expect(botRow(page, '研究员')).toHaveCount(1);
});

test('7 元应主人的话建 bot：左栏多一行，话下面有「去和研究员聊」，点了切过去', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push(
    { toolCalls: [{ name: 'create_bot', arguments: { name: '研究员', role: '查资料，写成一页小结', skills: [] } }] },
    { text: '建好了，你可以直接去找它。' },
  );
  await yuan.send(page, '帮我建个研究员');
  await expect(log(page)).toContainText('建好了，你可以直接去找它。');
  await expect(botRow(page, '研究员')).toHaveCount(1);
  const line = log(page).getByRole('button', { name: '去和研究员聊', exact: true });
  await expect(line).toBeVisible();
  await shot(page, '07-元建的bot-入口行');
  await line.click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('研究员');
  await expect(box(page)).toHaveAttribute('placeholder', '给研究员发消息');
});

// —— bot 自己的定时（q565）——
const ws = (page: Page) => page.locator('#workspace');
const botConv = (yuan: Yuan, name: string) => (yuan.ledger.db.prepare('SELECT c.id FROM conversations c JOIN bots b ON b.id=c.bot_id WHERE b.name=?').get(name) as { id: string }).id;
const botId = (yuan: Yuan, name: string) => (yuan.ledger.db.prepare('SELECT id FROM bots WHERE name=?').get(name) as { id: string }).id;
const soon = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const botSched = (yuan: Yuan, name: string, conv: string) => createSchedule(yuan.ledger, { name, kind: 'cron', cron: '0 9 * * 1', at: null, prompt: `做「${name}」`, next_at: soon(40), conv }, new Date());
/** 任务面板开着、翻到「定时」页。 */
async function openSchedules(page: Page) {
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await ws(page).locator('.ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
}
/** 账本里直接加了定时，看板重读才看得到：回元的主线、刷新、开「定时」页。 */
async function reloadToSchedules(page: Page) {
  await yuanRow(page).click();
  await page.reload();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await openSchedules(page);
}
const schedRow = (page: Page, id: string) => ws(page).locator(`[data-schedule="${id}"]`);
/** 总览里这个 bot 的那一行；点进去是它的「定时」页。 */
const overviewRow = (page: Page, yuan: Yuan, name: string) => ws(page).locator(`[data-bot-row="${botId(yuan, name)}"]`);
const schedBack = (page: Page) => ws(page).getByRole('button', { name: '返回定时', exact: true });

test('8 跟 bot 说一句就建成定时：总览里它那一行写上名字，资料里的「定时」卡从「还没有」变成它的名字', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  await whoMain(page).click();
  await expect(profile(page, '研究员')).toBeVisible();
  await openConfig(page);
  await expect(rowOfPage(page, 'bot-role')).toBeVisible();
  await expect(rowOfPage(page, 'bot-schedules')).toContainText('暂无');
  yuan.llm.plan.push(
    { toolCalls: [{ name: 'schedule', arguments: { action: 'create', name: '竞品周报', cron: '0 9 * * 1', prompt: '出一份竞品周报' } }] },
    { text: '好，每周一早上九点我出竞品周报。' },
  );
  await say(page, '每周一早上出一份竞品周报');
  await expect(log(page)).toContainText('每周一早上九点我出竞品周报');
  await expect(rowOfPage(page, 'bot-schedules')).toContainText('竞品周报');
  await shot(page, '11-bot资料-定时行');
  await openSchedules(page);
  const row = overviewRow(page, yuan, '研究员');
  await expect(row.locator('.ws-row-title')).toHaveText('研究员');
  await expect(row.locator('.ws-row-sub')).toContainText('竞品周报');
  await expect(row.locator('.task-row-time')).not.toHaveText('');
});

test('9 「定时」页分得清是谁的：主人的在「我的安排」，bot 的收成一行，不摊开', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const mine = botSched(yuan, '竞品周报', botConv(yuan, '研究员'));
  createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon(3), prompt: '提醒我交电费', next_at: soon(3) }, new Date());
  await reloadToSchedules(page);
  const groups = ws(page).locator('.ws-groups[aria-label=日程] > section');
  await expect(groups).toHaveCount(3);
  expect(await groups.evaluateAll(items => items.map(item => item.getAttribute('data-group')))).toEqual(['mine', 'yuan', 'bots']);
  await expect(ws(page).locator('[data-group=mine] [data-schedule]')).toHaveText(/交电费/);
  await expect(ws(page).locator('[data-group=bots] .ws-count')).toHaveText('1');
  await expect(overviewRow(page, yuan, '研究员')).toContainText('竞品周报');
  await expect(schedRow(page, mine.id)).toHaveCount(0);
  await shot(page, '09-定时页-三组');
  await shot(page, '09-定时页-三组', 'dark');
});

test('10 详情：副标题前有它的头像，底下输入框是「跟〈名字〉说」；说一句落在 bot 的对话里，主线没有', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const s = botSched(yuan, '竞品周报', botConv(yuan, '研究员'));
  createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon(3), prompt: '提醒我交电费', next_at: soon(3) }, new Date());
  await reloadToSchedules(page);
  await overviewRow(page, yuan, '研究员').click();
  await expect(ws(page).getByRole('heading', { name: '研究员 · 定时', exact: true })).toBeVisible();
  await schedRow(page, s.id).click();
  await expect(ws(page).locator('.sched-bot')).toHaveAttribute('data-sched-bot', botId(yuan, '研究员'));
  await expect(ws(page).locator('.sched-bot')).toHaveAttribute('aria-label', '研究员');
  await shot(page, '10-bot定时详情');
  await shot(page, '10-bot定时详情', 'dark');
  const input = ws(page).locator('input[aria-label="给研究员发消息"]');
  await expect(input).toBeVisible();
  yuan.llm.plan.push({ text: '好，周报改成周五出。' });
  await input.fill('改成周五出');
  await input.press('Enter');
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).toContainText('改成周五出');
  await expect(log(page)).toContainText('周报改成周五出');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).not.toContainText('周报改成周五出');
  await expect(log(page)).not.toContainText('改成周五出');
  // 一层层退：详情 → 它的「定时」页 → 总览。元的那条详情是「跟元说」
  await schedBack(page).click();
  await expect(schedRow(page, s.id)).toBeFocused();
  await schedBack(page).click();
  await expect(overviewRow(page, yuan, '研究员')).toBeFocused();
  await ws(page).locator('[data-group=mine] [data-schedule]').filter({ hasText: '交电费' }).click();
  await expect(ws(page).locator('input[aria-label="给元发消息"]')).toBeVisible();
  await expect(ws(page).locator('.sched-bot')).toHaveCount(0);
});

test('11 立即运行：bot 的对话多一句，「最近 7 次」多一个圆点，点圆点切到 bot 的对话', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const s = botSched(yuan, '竞品周报', botConv(yuan, '研究员'));
  await reloadToSchedules(page);
  await overviewRow(page, yuan, '研究员').click();
  await schedRow(page, s.id).click();
  const runs = ws(page).locator('.runs button.run');
  await expect(runs).toHaveCount(0);
  yuan.llm.plan.push({ text: '这周竞品没大动静。' });
  await ws(page).getByRole('button', { name: '立即运行', exact: true }).click();
  await expect(runs).toHaveCount(1);
  await botRow(page, '研究员').click();
  await expect(log(page)).toContainText('这周竞品没大动静。');
  await yuanRow(page).click();
  await expect(ws(page).locator('.sched-bot')).toBeVisible();
  await expect(log(page)).not.toContainText('这周竞品没大动静。');
  await runs.first().click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).toContainText('这周竞品没大动静。');
});

test('12 资料里的「定时」子页：只列它自己的；点进详情，「返回定时」回子页，「返回资料」回资料', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const a = botSched(yuan, '竞品周报', botConv(yuan, '研究员'));
  botSched(yuan, '论文速递', botConv(yuan, '研究员'));
  createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon(3), prompt: '提醒我交电费', next_at: soon(3) }, new Date());
  await yuanRow(page).click();
  await page.reload();
  await botRow(page, '研究员').click();
  await whoMain(page).click();
  await openConfig(page);
  await expect(rowOfPage(page, 'bot-schedules')).toContainText('竞品周报、论文速递');
  await rowOfPage(page, 'bot-schedules').click();
  await expect(ws(page).getByRole('heading', { name: '定时', level: 2, exact: true })).toBeVisible();
  const rows = ws(page).locator('[data-schedule]');
  await expect(rows).toHaveCount(2);
  await expect(ws(page).locator('[data-group=pulse]')).toContainText('每日检查');
  await expect(ws(page)).not.toContainText('交电费');
  await shot(page, '12-bot的定时子页');
  await schedRow(page, a.id).click();
  await expect(ws(page).locator('.sched-bot')).toHaveAttribute('aria-label', '研究员');
  await schedBack(page).click();
  await expect(rows).toHaveCount(2);
  await back(page).click();
  await expect(profile(page, '研究员')).toBeVisible();
});

test('12b 主动：配置页里关掉，「定时」总览那一行跟着变；从总览一层层进去、退回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  const id = botId(yuan, '研究员');
  yuan.ledger.db.prepare("INSERT INTO pulse_runs (at,kind,title,outcome,bot_id) VALUES (?,'follow','论文清单还差两篇','sent',?)").run(new Date(Date.now() - 3600_000).toISOString(), id);
  await page.reload();
  await whoMain(page).click();
  await openConfig(page);
  await expect(rowOfPage(page, 'bot-pulse')).toContainText('每日检查');
  await shot(page, '13-bot配置页');
  await shot(page, '13-bot配置页', 'dark');
  await rowOfPage(page, 'bot-pulse').click();
  const detail = ws(page).locator('section.pulse-detail');
  await expect(detail.locator('[data-pulse-run]')).toContainText('论文清单还差两篇');
  await shot(page, '14-bot主动');
  await detail.getByRole('switch').click();
  await expect(detail.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await back(page).click();
  await expect(rowOfPage(page, 'bot-pulse')).toContainText('已关闭');
  await openSchedules(page);
  await expect(overviewRow(page, yuan, '研究员').locator('.ws-row-sub')).toHaveText('已关闭');
  await overviewRow(page, yuan, '研究员').click();
  await expect(ws(page).getByRole('heading', { name: '研究员 · 定时', level: 2, exact: true })).toBeVisible();
  await ws(page).locator('[data-group=pulse] button').click();
  await detail.getByRole('switch').click();
  await expect(detail.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await schedBack(page).click();
  await expect(ws(page).locator('[data-group=pulse]')).toContainText('已开启');
  await schedBack(page).click();
  await expect(overviewRow(page, yuan, '研究员').locator('.ws-row-sub')).toHaveText('每日检查');
});

test('13 岗位说明自动保存：改了字不失焦，页头写「已保存」，切走再回来字还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  await whoMain(page).click();
  await openConfig(page);
  await rowOfPage(page, 'bot-role').click();
  const role = page.locator('textarea[aria-label="岗位说明"]');
  await role.fill('只看财报，写三句话结论');
  await expect(ws(page).getByRole('status', { name: '保存状态' })).toHaveText('已保存');
  await shot(page, '13-岗位说明-已保存');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await botRow(page, '研究员').click();
  await expect(role).toHaveValue('只看财报，写三句话结论');
  await back(page).click();
  await rowOfPage(page, 'bot-role').click();
  await expect(role).toHaveValue('只看财报，写三句话结论');
});

test('13b 交付前检查一条一条写：回车加一条，行首退格并回去，贴几行就是几条，回来还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  await whoMain(page).click();
  await openConfig(page);
  await rowOfPage(page, 'bot-role').click();
  const list = ws(page).getByRole('list', { name: '交付前检查' });
  const texts = () => list.getByRole('textbox').evaluateAll(all => all.map(el => (el as HTMLTextAreaElement).value));
  await list.getByRole('textbox', { name: '添加检查' }).click();
  await page.keyboard.type('数字对过');
  await page.keyboard.press('Enter');
  await page.keyboard.type('来源写全');
  expect(await texts()).toEqual(['数字对过', '来源写全', '']);
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  expect(await texts()).toEqual(['数字对过来源写全', '']);
  // 光标停在接缝上：从这里再拆开。
  await page.keyboard.press('Enter');
  expect(await texts()).toEqual(['数字对过', '来源写全', '']);
  await list.getByRole('textbox', { name: '添加检查' }).fill('没有错别字\n图能打开');
  await expect.poll(texts).toEqual(['数字对过', '来源写全', '没有错别字', '图能打开', '']);
  await back(page).click();
  await rowOfPage(page, 'bot-role').click();
  await expect.poll(texts).toEqual(['数字对过', '来源写全', '没有错别字', '图能打开', '']);
});

test('14 归档的 bot 不在「定时」总览里；恢复后又在', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  botSched(yuan, '竞品周报', botConv(yuan, '研究员'));
  createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon(3), prompt: '提醒我交电费', next_at: soon(3) }, new Date());
  await reloadToSchedules(page);
  await expect(overviewRow(page, yuan, '研究员')).toContainText('竞品周报');
  await rowMenu(page, botRow(page, '研究员'), '归档');
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(botRow(page, '研究员')).toHaveCount(0);
  // 不刷新：总览当场少掉它那一行
  await openSchedules(page);
  await expect(ws(page).locator('[data-schedule]').filter({ hasText: '交电费' })).toHaveCount(1);
  await expect(ws(page).locator('[data-group=bots]')).toHaveCount(0);
  await openSettings(page, 'archive');
  await sectionOf(page, 'archive').getByRole('button', { name: '恢复 研究员', exact: true }).click();
  await closeSettings(page);
  await expect(botRow(page, '研究员')).toHaveCount(1);
  await openSchedules(page);
  await expect(overviewRow(page, yuan, '研究员')).toContainText('竞品周报');
});
