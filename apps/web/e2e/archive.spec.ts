// 设置 → 归档（q561）：收起来的直连对话、旁聊、任务文件，在这里看、在这里恢复。
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { closeSettings, openSettings, openTaskDetail, sectionOf, seedDoneTask } from './shared.ts';

const SHOTS = join(homedir(), 'runs/yuan/1204-archive/shots');

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const rowOf = (page: Page, title: string | RegExp) => side(page).locator('button.side-row[data-conv]').filter({ hasText: title });
const subRows = (page: Page) => side(page).locator('ul.side-subs button.side-row');
const plusBtn = (page: Page) => side(page).getByRole('button', { name: '旁聊', exact: true });
const plusMenu = (page: Page) => page.locator('#side-plus-menu');
const lower = (page: Page) => side(page).locator('section.side-lower');
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
/** 左栏行的「⋯」菜单里选「归档」再「确认归档」。 */
async function archiveRow(page: Page, row: Locator) {
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
}
async function newSide(page: Page) {
  const before = await subRows(page).count();
  await plusBtn(page).click();
  await expect(subRows(page)).toHaveCount(before + 1);
}
/** 新建直连对话：挑 Hermes 和一个假的文件夹，创建。返回文件夹名。 */
async function newDirect(page: Page, yuan: Yuan) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-e2e-proj-'));
  yuan.mac.folders.pick = async () => dir;
  await plusBtn(page).click({ button: 'right' });
  await plusMenu(page).getByRole('menuitem', { name: '新建对话', exact: true }).click();
  const card = page.locator('#new-conversation');
  await expect(card).toBeVisible();
  await card.getByRole('radio', { name: /Hermes/ }).click();
  await card.locator('.new-conv-folder').click();
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
  return dir.split('/').at(-1) ?? dir;
}

// 任务「调研」交的两个文件：一份会议纪要、一份周报草稿。
const seedFiles = (yuan: Yuan) => seedDoneTask(yuan, '调研', [['out-notes', '会议纪要.md', '# 会议纪要\n\n正文。\n'], ['out-weekly', '周报草稿.md', '# 周报草稿\n\n正文。\n']]);
const openSpace = async (page: Page, task: string) => { await openTaskDetail(page, task); };
const spaceRow = (page: Page, id: string) => page.locator(`aside#workspace button.doc-card[data-row-file=${id}]`);
const previewOf = (page: Page, name: string) => page.locator(`section.file-preview[aria-label="${name}"]`);
const archiveBtn = (page: Page, name: string) => previewOf(page, name).getByRole('button', { name: '归档', exact: true });

// 设置里的归档页。
const arc = (page: Page) => sectionOf(page, 'archive');
const arcRows = (page: Page) => arc(page).locator('li.cat[data-archived]');
const arcRow = (page: Page, text: string | RegExp) => arcRows(page).filter({ hasText: text });
const arcGroup = (page: Page, label: string) => arc(page).locator(`section.set-group[aria-label="${label}"]`);
const arcSearch = (page: Page) => arc(page).getByRole('searchbox', { name: '搜索归档' });
const arcTabs = (page: Page) => arc(page).getByRole('group', { name: '归档', exact: true });
const arcEmpty = (page: Page) => arc(page).getByRole('status').filter({ hasText: '暂无归档' });

async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  for (const [scheme, tag] of [['light', '日'], ['dark', '夜']] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS, `${name}-${tag}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('什么都没归档：设置 → 归档只有「暂无归档」，没有搜索框', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'archive');
  await expect(arcEmpty(page)).toBeVisible();
  await expect(arcSearch(page)).toHaveCount(0);
  await expect(arcRows(page)).toHaveCount(0);
  await expect(arc(page).getByRole('button', { name: '关闭' })).toHaveCount(1);
});

test('旁聊归档后在归档页：名字是那句话，下面是元，有时间，只有一类没有分段；恢复后左栏那条回来', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '嗯，这个想法不错。' });
  await newSide(page);
  await say(page, '这是一个值得归档的想法');
  await expect(log(page)).toContainText('嗯，这个想法不错。');
  await archiveRow(page, rowOf(page, '这是一个值得归档的想法'));
  await expect(rowOf(page, '这是一个值得归档的想法')).toHaveCount(0);

  await openSettings(page, 'archive');
  await expect(arcRows(page)).toHaveCount(1);
  const row = arcRows(page).first();
  await expect(row).toHaveAttribute('data-kind', 'side');
  await expect(row.locator('.cat-name')).toContainText('这是一个值得归档的想法');
  await expect(row.locator('.cat-blurb')).toHaveText('元');
  await expect(row.locator('time.arc-time')).not.toBeEmpty();
  await expect(arcTabs(page)).toHaveCount(0);
  await expect(arcGroup(page, '旁聊').locator('.set-group-title')).toHaveText('旁聊');

  await row.getByRole('button', { name: /^恢复 / }).click();
  await expect(arcRows(page)).toHaveCount(0);
  await expect(arcEmpty(page)).toBeVisible();
  await closeSettings(page);
  await expect(rowOf(page, '这是一个值得归档的想法')).toBeVisible();
});

test('一句没说过的空旁聊（切走就被收掉）不出现在归档页', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await yuanRow(page).click();
  await expect(subRows(page)).toHaveCount(0);
  await openSettings(page, 'archive');
  await expect(arcEmpty(page)).toBeVisible();
  await expect(arcRows(page)).toHaveCount(0);
});

test.describe('直连对话', () => {
  test.use({ workerScene: 'message:这是 fake agent 的回复。' });

  test('归档直连对话：归档页只有「对话」一行，旁聊不单列；恢复后对话和它的旁聊一起回到原来那一区', async ({ page, yuan }) => {
    await yuan.open(page);
    const folder = await newDirect(page, yuan);
    await say(page, '看看 README');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    const direct = lower(page).locator('button.side-row[data-conv]').filter({ hasText: '看看 README' });
    await expect(direct).toHaveCount(1);
    await plusBtn(page).click();
    await expect(subRows(page)).toHaveCount(1);
    await say(page, '旁聊里问一句');
    await expect(subRows(page).first()).toContainText('旁聊里问一句');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');

    await archiveRow(page, direct);
    await expect(lower(page)).toHaveCount(0);
    await expect(subRows(page)).toHaveCount(0);

    await openSettings(page, 'archive');
    await expect(arcRows(page)).toHaveCount(1);
    const row = arcRows(page).first();
    await expect(row).toHaveAttribute('data-kind', 'agent');
    await expect(row.locator('.cat-blurb')).toHaveText(`Hermes · ${folder}`);
    await expect(arcGroup(page, '对话')).toBeVisible();
    await expect(arcRow(page, '旁聊里问一句')).toHaveCount(0);
    await expect(arcTabs(page)).toHaveCount(0);

    await row.getByRole('button', { name: /^恢复 / }).click();
    await expect(arcEmpty(page)).toBeVisible();
    await closeSettings(page);
    await expect(lower(page).locator('button.side-row[data-conv]').filter({ hasText: '看看 README' })).toHaveCount(1);
    await expect(subRows(page)).toHaveCount(1);
    await expect(subRows(page).first()).toContainText('旁聊里问一句');
  });
});

test('文件：任务详情里点开预览，预览头上归档；归档页有它，写着文件名和任务名；恢复后归档页清空', async ({ page, yuan }) => {
  const task = seedFiles(yuan);
  await yuan.open(page);
  await openSpace(page, task);
  await expect(spaceRow(page, 'out-notes')).toBeVisible();
  await expect(spaceRow(page, 'out-weekly')).toBeVisible();

  await spaceRow(page, 'out-weekly').click();
  await expect(previewOf(page, '周报草稿.md')).toBeVisible();
  await archiveBtn(page, '周报草稿.md').click();
  await expect(previewOf(page, '周报草稿.md')).toHaveCount(0);
  await expect(spaceRow(page, 'out-weekly')).toHaveCount(0);
  await expect(spaceRow(page, 'out-notes')).toBeVisible();

  await openSettings(page, 'archive');
  const files = arcGroup(page, '文件').locator('li.cat');
  await expect(files).toHaveCount(1);
  await expect(files.nth(0).locator('.cat-name')).toHaveText('周报草稿.md');
  await expect(files.nth(0).locator('.cat-blurb')).toHaveText('调研');
  await expect(files.nth(0).locator('time.arc-time')).not.toBeEmpty();

  await arcRow(page, '周报草稿.md').getByRole('button', { name: '恢复 周报草稿.md' }).click();
  await expect(arcRows(page)).toHaveCount(0);
  await closeSettings(page);
  await page.reload();
  await expect(spaceRow(page, 'out-weekly')).toBeVisible();
});

/** 三类各一条：旁聊、直连对话（要 workerScene）、任务文件。 */
async function seedMixed(page: Page, yuan: Yuan, withDirect: boolean) {
  const task = seedFiles(yuan);
  await yuan.open(page);
  // 种下的那张做完的票会让元先汇报一轮：等它说完再排剧本，不然这一句被它吃掉。
  await expect(log(page)).toContainText('本地回复');
  yuan.llm.plan.push({ text: '周末可以去西湖走走。' });
  await newSide(page);
  await say(page, '帮我想想周末去哪里玩');
  await expect(log(page)).toContainText('西湖');
  await archiveRow(page, rowOf(page, '帮我想想周末去哪里玩'));
  if (withDirect) {
    await newDirect(page, yuan);
    await say(page, '看看 README');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    await archiveRow(page, lower(page).locator('button.side-row[data-conv]'));
    await expect(lower(page)).toHaveCount(0);
  }
  await openSpace(page, task);
  await spaceRow(page, 'out-weekly').click();
  await archiveBtn(page, '周报草稿.md').click();
  await expect(previewOf(page, '周报草稿.md')).toHaveCount(0);
}

test('两类以上有归档：出现分段；选「旁聊」只剩那一组且不带标题，选回「全部」各组带标题；搜索、乱码、Esc', async ({ page, yuan }) => {
  await seedMixed(page, yuan, false);
  await openSettings(page, 'archive');
  await expect(arcTabs(page).getByRole('button')).toHaveText(['全部', '旁聊', '文件']);
  await expect(arcRows(page)).toHaveCount(2);
  await expect(arc(page).locator('.set-group-title')).toHaveText(['旁聊', '文件']);

  await arcTabs(page).getByRole('button', { name: '旁聊', exact: true }).click();
  await expect(arcRows(page)).toHaveCount(1);
  await expect(arcRows(page).first()).toHaveAttribute('data-kind', 'side');
  await expect(arc(page).locator('.set-group-title')).toHaveCount(0);
  await arcTabs(page).getByRole('button', { name: '全部', exact: true }).click();
  await expect(arc(page).locator('.set-group-title')).toHaveText(['旁聊', '文件']);

  await arcSearch(page).fill('周报');
  await expect(arcRows(page)).toHaveCount(1);
  await expect(arcRows(page).first()).toHaveAttribute('data-kind', 'file');
  await arcSearch(page).fill('张三李四王五');
  await expect(arcRows(page)).toHaveCount(0);
  await expect(arc(page).getByText('没有找到', { exact: true })).toBeVisible();
  await arcSearch(page).press('Escape');
  await expect(arcSearch(page)).toHaveValue('');
  await expect(arcRows(page)).toHaveCount(2);
  await expect(page.locator('#settings')).toBeVisible();
});

test('归档页没有删除按钮，也没有点不动的按钮', async ({ page, yuan }) => {
  await seedMixed(page, yuan, false);
  await openSettings(page, 'archive');
  await expect(arcRows(page)).toHaveCount(2);
  await expect(arc(page).getByRole('button', { name: /删除|永久|清空/ })).toHaveCount(0);
  await expect(arc(page).locator('button:disabled')).toHaveCount(0);
  const names = await arc(page).getByRole('button').allTextContents();
  expect(names.filter(n => n.trim() && !/^(全部|旁聊|文件|对话|恢复|关闭)$/.test(n.trim()))).toEqual([]);
});

test.describe('截图', () => {
  test.use({ workerScene: 'message:这是 fake agent 的回复。' });

  test('日夜截图：全部、选一类、搜索命中、预览头归档钮、暂无归档', async ({ page, yuan }) => {
    const task = seedFiles(yuan);
    await yuan.open(page);
    await openSettings(page, 'archive');
    await expect(arcEmpty(page)).toBeVisible();
    await shot(page, '06-暂无归档');
    await closeSettings(page);

    // 预览头上的归档钮。
    await openSpace(page, task);
    await spaceRow(page, 'out-weekly').click();
    await expect(previewOf(page, '周报草稿.md')).toBeVisible();
    await shot(page, '05-预览头归档钮');
    await previewOf(page, '周报草稿.md').getByRole('button', { name: '返回' }).click();

    // 三类各归档一条。
    yuan.llm.plan.push({ text: '周末可以去西湖走走，人少的时候最舒服。' });
    await newSide(page);
    await say(page, '帮我想想周末去哪里玩');
    await expect(log(page)).toContainText('西湖');
    await archiveRow(page, rowOf(page, '帮我想想周末去哪里玩'));
    await newDirect(page, yuan);
    await say(page, '看看 README');
    await expect(log(page)).toContainText('这是 fake agent 的回复。');
    await archiveRow(page, lower(page).locator('button.side-row[data-conv]'));
    await expect(lower(page)).toHaveCount(0);
    await spaceRow(page, 'out-weekly').click();
    await archiveBtn(page, '周报草稿.md').click();
    await expect(previewOf(page, '周报草稿.md')).toHaveCount(0);

    await openSettings(page, 'archive');
    await expect(arcRows(page)).toHaveCount(3);
    await expect(arcTabs(page).getByRole('button')).toHaveText(['全部', '对话', '旁聊', '文件']);
    await shot(page, '01-全部');
    await arcTabs(page).getByRole('button', { name: '文件', exact: true }).click();
    await expect(arcRows(page)).toHaveCount(1);
    await shot(page, '02-选文件');
    await arcTabs(page).getByRole('button', { name: '全部', exact: true }).click();
    await arcSearch(page).fill('西湖');
    await arcSearch(page).fill('周末');
    await expect(arcRows(page)).toHaveCount(1);
    await shot(page, '03-搜索命中');
  });
});
