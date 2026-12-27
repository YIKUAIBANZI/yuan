// 元应主人的话另开一条旁聊（q566）：看板跟过去、原对话留一行、刷新不跳、人在别处不抢、收起后变字、bot 下也一样。真 core + 假模型。
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const SHOTS = join(homedir(), 'runs/yuan/1204-bots/shots');

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const botRow = (page: Page, name: string) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: name });
const subRow = (page: Page, title: string) => side(page).locator('ul.side-subs button.side-row').filter({ hasText: title });
const plusBtn = (page: Page) => side(page).getByRole('button', { name: '旁聊', exact: true });
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const head = (page: Page) => page.locator('.chat-head');
const line = (page: Page) => log(page).locator('.msg-made[data-made="side"]');
const TITLE = '周末去哪玩';
const ABOUT = '周末想出门，挑个地方';

const opens = (title = TITLE, reply = '开好了，你过去聊。') => [
  { toolCalls: [{ name: 'open_side', arguments: { title, about: ABOUT } }] },
  { text: reply },
];

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
async function rowMenu(page: Page, row: Locator, item: string) {
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
async function shot(page: Page, name: string, scheme: 'light' | 'dark' = 'light') {
  mkdirSync(SHOTS, { recursive: true });
  await page.emulateMedia({ colorScheme: scheme });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}${scheme === 'dark' ? '-暗' : ''}.png`) });
  await page.emulateMedia({ colorScheme: 'light' });
}
/** 新建卡不再问岗位；要岗位说明的用例建好后直接改。 */
const setRole = (page: Page, name: string, role: string) => page.evaluate(async ([n, r]) => {
  const { bots } = await (await fetch('/api/bots')).json() as { bots: { id: string; name: string }[] };
  await fetch(`/api/bots/${bots.find(b => b.name === n)?.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: r }) });
}, [name, role]);
async function makeBot(page: Page, _yuan: Yuan, name: string, role: string) {
  await plusBtn(page).click({ button: 'right' });
  await page.locator('#side-plus-menu').getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const card = page.locator('#new-bot');
  await expect(card).toBeVisible();
  // 卡开出来后下一帧才把焦点落到名字上：等它落定再打字，不然后面那格的字会被抢进名字里。
  await expect(card.locator('input[aria-label="名字"]')).toBeFocused();
  await card.locator('input[aria-label="名字"]').fill(name);
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
  await expect(botRow(page, name)).toHaveAttribute('aria-current', 'page');
  await setRole(page, name, role);
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('1 元回话一到：看板切到新旁聊，左栏那条选中，对话头是它的名字，输入框空着有焦点；在那边说话元照常回', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push(...opens());
  await say(page, '这个另开一条聊');
  await expect(subRow(page, TITLE)).toHaveAttribute('aria-current', 'page');
  await expect(yuanRow(page)).not.toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText(TITLE);
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue('');
  await expect(log(page)).not.toContainText('开好了，你过去聊。');
  await shot(page, '40-元开了旁聊-切过去');
  yuan.llm.plan.push({ text: '旁聊里的回复：去郊野公园。' });
  await say(page, '推荐一个地方');
  await expect(log(page)).toContainText('旁聊里的回复：去郊野公园。');
  await expect(subRow(page, TITLE)).toHaveAttribute('aria-current', 'page');
});

test('2 回到原对话：元那句话下面有一行写旁聊名字，点了切过去；刷新不自动切，那一行还在', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push(...opens());
  await say(page, '这个另开一条聊');
  await expect(subRow(page, TITLE)).toHaveAttribute('aria-current', 'page');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).toContainText('开好了，你过去聊。');
  const l = line(page);
  await expect(l).toHaveCount(1);
  const btn = l.locator('button.msg-ticket');
  await expect(btn).toHaveAccessibleName(`去旁聊「${TITLE}」`);
  await expect(btn).toContainText(TITLE);
  // 步骤行不再把同一件事说一遍。
  await expect(log(page).locator('.steps')).toHaveCount(0);
  // 小签挂在气泡下面、宽度跟着字走，不横贯整栏。
  const bubble = await log(page).locator('.msg-yuan .msg-text').last().boundingBox() ?? { x: 0, y: 0, height: 0 };
  const chip = await btn.boundingBox() ?? { x: 0, y: 0, width: 0 };
  expect(chip.x).toBeGreaterThan(bubble.x);
  expect(chip.y).toBeGreaterThan(bubble.y + bubble.height);
  expect(chip.width).toBeLessThan(240);
  await shot(page, '41-原对话里那一行');
  await shot(page, '41-原对话里那一行', 'dark');
  await page.reload();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(subRow(page, TITLE)).not.toHaveAttribute('aria-current', 'page');
  await expect(line(page)).toHaveCount(1);
  await line(page).locator('button.msg-ticket').click();
  await expect(subRow(page, TITLE)).toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText(TITLE);
});

test('3 回话没说完时主人已去看别的对话：说完不切，眼前那条不变，原对话里照样有一行', async ({ page, yuan }) => {
  await yuan.open(page);
  await plusBtn(page).click();
  await expect(side(page).locator('ul.side-subs button.side-row')).toHaveCount(1);
  // 空旁聊切走会自动收起，先说一句让它留着。
  yuan.llm.plan.push({ text: '另一条旁聊的回复。' });
  await say(page, '另一件事');
  await expect(log(page)).toContainText('另一条旁聊的回复。');
  const conv = await side(page).locator('ul.side-subs button.side-row').first().getAttribute('data-conv');
  const other = side(page).locator(`ul.side-subs button.side-row[data-conv="${conv}"]`);
  await expect(other).toHaveAttribute('aria-current', 'page');
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  const gate = createGate();
  yuan.llm.plan.push(
    { toolCalls: [{ name: 'open_side', arguments: { title: TITLE, about: ABOUT } }] },
    { text: '开好了，你过去聊。', pauseAfterChars: 1, gate },
  );
  await say(page, '这个另开一条聊');
  // 工具已执行、旁聊已建好，回话还卡着。
  await expect(subRow(page, TITLE)).toHaveCount(1);
  await other.click();
  await expect(other).toHaveAttribute('aria-current', 'page');
  gate.release();
  await page.waitForTimeout(1500);
  await expect(other).toHaveAttribute('aria-current', 'page');
  await expect(subRow(page, TITLE)).not.toHaveAttribute('aria-current', 'page');
  await yuanRow(page).click();
  await expect(log(page)).toContainText('开好了，你过去聊。');
  await expect(line(page)).toHaveCount(1);
  await expect(line(page).locator('button.msg-ticket')).toContainText(TITLE);
});

test('4 旁聊收起后：那一行变成字，不是按钮，名字还在；刷新还是', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push(...opens());
  await say(page, '这个另开一条聊');
  await expect(subRow(page, TITLE)).toHaveAttribute('aria-current', 'page');
  await yuanRow(page).click();
  await expect(line(page).locator('button.msg-ticket')).toHaveCount(1);
  await rowMenu(page, subRow(page, TITLE), '归档');
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(subRow(page, TITLE)).toHaveCount(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  const l = line(page);
  await expect(l).toHaveCount(1);
  await expect(l.locator('button')).toHaveCount(0);
  await expect(l.locator('span.msg-ticket')).toContainText(TITLE);
  await shot(page, '42-旁聊收起后');
  await page.reload();
  await expect(line(page).locator('button')).toHaveCount(0);
  await expect(line(page)).toContainText(TITLE);
});

test('5 bot 的对话里一样：切到 bot 开的旁聊，旁聊挂在 bot 下，回 bot 对话有那一行', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料');
  yuan.llm.plan.push(...opens('选题讨论', '开好了，去那边聊。'));
  await say(page, '这个另开一条聊');
  await expect(subRow(page, '选题讨论')).toHaveAttribute('aria-current', 'page');
  await expect(botRow(page, '研究员')).not.toHaveAttribute('aria-current', 'page');
  await expect(head(page)).toContainText('选题讨论');
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue('');
  await expect(yuanRow(page).locator('xpath=ancestor::nav//ul[contains(@class,"side-subs")]')).toHaveCount(1);
  await botRow(page, '研究员').click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(line(page)).toHaveCount(1);
  await expect(line(page).locator('button.msg-ticket')).toContainText('选题讨论');
  await shot(page, '43-bot开的旁聊');
  // 主线里没有这一行
  await yuanRow(page).click();
  await expect(line(page)).toHaveCount(0);
});
