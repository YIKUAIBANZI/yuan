// 元派活给 bot（q567）：主人在主线说一句 → 元交活 → bot 在它的对话里做 → 元转述。真 core + 假模型。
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
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.locator('form.composer textarea');
const ws = (page: Page) => page.locator('#workspace');
const toggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
// 同一张票的回执行会出现在每条提到它的元的回复下面，状态只看第一条
const lines = (page: Page) => log(page).locator('button.taskline-main[data-task-id]');
const lineOf = (page: Page, text?: string) => (text ? lines(page).filter({ hasText: text }) : lines(page)).first();
const taskId = async (line: Locator) => await line.getAttribute('data-task-id') ?? '';
const topOf = async (l: Locator) => (await l.boundingBox())?.y ?? NaN;
const cards = (page: Page) => log(page).locator('article.handoff[data-handoff="ticket"]');
const answers = (page: Page) => log(page).locator('article.handoff[data-handoff="answer"]');

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
/** 新建卡不再问岗位；要岗位说明的用例建好后直接改。 */
const setRole = (page: Page, name: string, role: string) => page.evaluate(async ([n, r]) => {
  const { bots } = await (await fetch('/api/bots')).json() as { bots: { id: string; name: string }[] };
  await fetch(`/api/bots/${bots.find(b => b.name === n)?.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: r }) });
}, [name, role]);
async function makeBot(page: Page, _yuan: Yuan, name: string, role: string) {
  await page.locator('nav.side').getByRole('button', { name: '旁聊', exact: true }).click({ button: 'right' });
  await page.locator('#side-plus-menu').getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const card = page.locator('#new-bot');
  // 卡开出来后下一帧才把焦点落到名字上：等它落定再打字，不然后面那格的字会被抢进名字里。
  await expect(card.locator('input[aria-label="名字"]')).toBeFocused();
  await card.locator('input[aria-label="名字"]').fill(name);
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
  await expect(botRow(page, name)).toHaveAttribute('aria-current', 'page');
  await setRole(page, name, role);
}
async function shot(page: Page, name: string, scheme: 'light' | 'dark' = 'light') {
  mkdirSync(SHOTS, { recursive: true });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.emulateMedia({ colorScheme: scheme });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}${scheme === 'dark' ? '-dark' : ''}.png`) });
  await page.emulateMedia({ colorScheme: 'light' });
}

// —— 假模型分流：元和各 bot 的请求会交错，按请求内容各走各的队列 ——
type Step = Parameters<Yuan['llm']['plan']['push']>[0] | (() => Parameters<Yuan['llm']['plan']['push']>[0]);
/** 工具表里有 assign_bot 的是元，系统提示里有「你现在是「名字」」的是那个 bot；其余（挑技能那条）照旧走 plan。 */
function route(yuan: Yuan) {
  const main: Step[] = []; const bots = new Map<string, Step[]>();
  const orig = yuan.llm.plan.shift.bind(yuan.llm.plan);
  yuan.llm.plan.shift = () => {
    const body = yuan.llm.requests.at(-1)?.body ?? '';
    const pick = (q: Step[] | undefined) => { const s = q?.shift(); return typeof s === 'function' ? s() : s ?? {}; };
    if (body.includes('"assign_bot"')) return pick(main);
    for (const [name, q] of bots) if (body.includes(`你现在是「${name}」`)) return pick(q);
    return orig();
  };
  const bot = (name = '研究员') => { let q = bots.get(name); if (!q) bots.set(name, q = []); return q; };
  return { main, bot };
}
const call = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ name, arguments: args, id: `c-${Math.random().toString(36).slice(2)}` }] });
const job = (title = '三家春茶价格') => ({ bot: '研究员', title, goal: '查三家春茶的现价', deliverable: '一张三家价格对照', acceptance: ['三家都有价格', '写明哪天的价'], context: '只看杭州的店' });
const lastTicket = (yuan: Yuan) => (yuan.ledger.db.prepare('SELECT id FROM tickets ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
const answerBot = (yuan: Yuan, answer: string) => () => call('answer_bot', { ticket: lastTicket(yuan), answer });

/** 主线、研究员已建好、人在主线；剧本分流装好。 */
async function setup(page: Page, yuan: Yuan) {
  await yuan.open(page);
  await makeBot(page, yuan, '研究员', '查资料，写成一页小结');
  const R = route(yuan);
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  return R;
}
/** 夹具自带 3 件等你的事。bot 的票不能往里加：等你组里没有 bot 的行，主线头像的「N 件事等你」数不变，回执行没有这两个词。 */
async function noWaiting(page: Page) {
  await expect(ws(page).locator('[data-group="waiting"] [data-row-bot]')).toHaveCount(0);
  if (await yuanRow(page).getAttribute('aria-current') === 'page') {
    await expect(page.locator('.chat-head').getByRole('button', { name: /元的资料/ })).toHaveAccessibleName(/3 件事待处理/);
    await expect(log(page).locator('.taskline').filter({ hasText: /待处理|验收/ })).toHaveCount(0);
  }
}
const openTasks = async (page: Page) => { if (await toggle(page).getAttribute('aria-pressed') !== 'true') await toggle(page).click(); };
const rowOf = (page: Page, id: string) => ws(page).locator(`[data-row-task="${id}"]`);
/** 今天页里收了尾的行折在「已完成」里，看之前先展开。 */
const showSettled = async (page: Page) => { const fold = ws(page).locator('[data-fold="settled"]'); if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click(); };

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test('1 派出去、做完、回来：回执行、元交来的卡、元转述；任务面板在已结束、不在等你', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const hold = createGate();
  R.main.push(call('assign_bot', job()), { text: '交给研究员了，它去查三家春茶。' }, { text: '研究员查完了：三家都在 200 元上下，我对过日期。' });
  R.bot().push({ text: '三家春茶：A 188、B 205、C 199，都是今天的价。', pauseAfterChars: 1, gate: hold });
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(log(page)).toContainText('交给研究员了，它去查三家春茶。');
  const line = lineOf(page);
  await expect(line).toBeVisible();
  await expect(line).toHaveAttribute('data-bot-state', 'running');
  await expect(line).toHaveAccessibleName('研究员：三家春茶价格，进行中');
  await expect(line).toContainText('研究员');
  await expect(line).toContainText('三家春茶价格');
  const id = await taskId(line);
  await expect(botRow(page, '研究员').locator('.side-row-sub')).toContainText('进行中 · 三家春茶价格');
  await noWaiting(page);
  await shot(page, '14-主线-派出去的回执行');
  // 切到研究员的对话：元交来的卡，在做
  await botRow(page, '研究员').click();
  const card = cards(page);
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('id', `message-assign:${id}`);
  await expect(card).toHaveAttribute('data-ticket-id', id);
  await expect(card).toHaveAttribute('data-bot-state', 'running');
  await expect(card.locator('.handoff-state')).toHaveText('进行中');
  await expect(card).toContainText('元交来');
  await expect(card).toContainText('三家春茶价格');
  await expect(card).toContainText('做什么');
  await expect(card).toContainText('查三家春茶的现价');
  await expect(card).toContainText('交什么');
  await expect(card).toContainText('一张三家价格对照');
  await expect(card.locator('details[data-part="acceptance"]')).toBeVisible();
  await expect(card.locator('details[data-part="context"]')).toBeVisible();
  await shot(page, '15-bot对话-元交来的卡-在做');
  hold.release();
  await expect(card.locator('.handoff-state')).toHaveText('已完成');
  await expect(card).toHaveAttribute('data-bot-state', 'done');
  await expect(log(page)).toContainText('三家春茶：A 188、B 205、C 199');
  // 卡在上，bot 的回话在卡下面
  const cardY = await topOf(card);
  const replyY = await topOf(log(page).getByText('三家春茶：A 188、B 205、C 199，都是今天的价。'));
  expect(replyY).toBeGreaterThan(cardY);
  await expect(botRow(page, '研究员').locator('.side-row-sub')).not.toContainText('进行中');
  await shot(page, '16-bot对话-做完');
  await shot(page, '16-bot对话-做完', 'dark');
  // 验收收着，点了展开，两条都在
  const acceptance = card.locator('details[data-part="acceptance"]');
  await expect(acceptance).not.toHaveAttribute('open', '');
  await acceptance.locator('summary').click();
  await expect(acceptance.locator('li')).toHaveText(['三家都有价格', '写明哪天的价']);
  await expect(card.locator('details[data-part="context"]')).not.toHaveAttribute('open', '');
  await shot(page, '17-bot对话-验收展开');
  // 回到主线：元转述，回执行「做完」
  await yuanRow(page).click();
  await expect(log(page)).toContainText('研究员查完了：三家都在 200 元上下，我对过日期。');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
  await expect(lineOf(page)).toHaveAccessibleName('研究员：三家春茶价格，已完成');
  await expect(log(page)).not.toContainText('三家春茶：A 188');
  await expect(log(page).locator('article.handoff')).toHaveCount(0);
  await noWaiting(page);
  // 同一件活只在最后提到它的那句下面留一行。
  await expect(lines(page)).toHaveCount(1);
  await shot(page, '18-主线-元转述和回执');
  await shot(page, '18-主线-元转述和回执', 'dark');
  // 任务面板：已结束的组里，不在等你里，行首是 bot 的头像
  await openTasks(page);
  await showSettled(page);
  const row = rowOf(page, id);
  await expect(row).toBeVisible();
  await expect(ws(page).locator('[data-group="today"]').locator(`[data-row-task="${id}"]`)).toHaveCount(1);
  await expect(ws(page).locator('[data-group="waiting"] [data-row-bot]')).toHaveCount(0);
  await expect(ws(page).locator('[data-group="running"]')).toHaveCount(0);
  await expect(row.locator('.row-mark[role=img]')).toHaveAttribute('aria-label', '研究员');
  await expect(row).toContainText('三家春茶价格');
  await expect(row).toContainText('已完成');
  await shot(page, '22-任务面板-bot的票');
  await noWaiting(page);
});

test('2 点回执行、点任务面板的行：切到研究员的对话，那张卡在可视区里', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员交回来了。' });
  R.bot().push({ text: '查好了。' });
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(log(page)).toContainText('研究员交回来了。');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
  const id = await taskId(lineOf(page));
  // 把对话撑长，卡才可能在可视区外：先在研究员那边多聊几句（每句都有回话）
  await botRow(page, '研究员').click();
  for (let i = 0; i < 12; i++) {
    R.bot().push({ text: `补充第 ${i + 1} 条：这一条说得长一点，好把卡顶出可视区。这一条说得长一点，好把卡顶出可视区。` });
    await say(page, `再说第 ${i + 1} 条`);
    await expect(log(page)).toContainText(`补充第 ${i + 1} 条`);
  }
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await lineOf(page).click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(cards(page)).toBeInViewport();
  await expect(cards(page)).toHaveAttribute('data-ticket-id', id);
  // 任务面板的行
  await yuanRow(page).click();
  await openTasks(page);
  await showSettled(page);
  await rowOf(page, id).click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(cards(page)).toBeInViewport();
});

test('3 主人停在研究员的对话里，票来了：不刷新，卡自己出现，在做 → 做完', async ({ page, yuan, browser }) => {
  const R = await setup(page, yuan);
  await botRow(page, '研究员').click();
  await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
  await expect(cards(page)).toHaveCount(0);
  const hold = createGate();
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员交回来了。' });
  R.bot().push({ text: '查好了：三家都有价。', pauseAfterChars: 1, gate: hold });
  // 另开一页在主线说话；这一页不动
  const other = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await yuan.open(other);
    await say(other, '让研究员查一下三家春茶的价格');
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page)).toHaveAttribute('data-bot-state', 'running');
    await expect(cards(page).locator('.handoff-state')).toHaveText('进行中');
    await expect(botRow(page, '研究员')).toHaveAttribute('aria-current', 'page');
    hold.release();
    await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
    await expect(log(page)).toContainText('查好了：三家都有价。');
  } finally { hold.release(); await other.close(); }
});

test('4 bot 问元、元答：正在询问元 → 元答的卡 → bot 接着做 → 做完，主线有元转述', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const wake = createGate();
  R.main.push(call('assign_bot', job()), { text: '交出去了。' },
    // 元被叫醒，先扣着，好让「在问元」停得住
    () => ({ ...answerBot(yuan, '含税价')(), text: '好', pauseAfterChars: 1, gate: wake }),
    { text: '答了它，让它接着做。' }, { text: '研究员查完了，含税价三家都在 200 上下。' });
  R.bot().push(call('ask_yuan', { question: '价格含税还是不含税？' }), { text: '卡在：价格要不要含税。' }, { text: '按含税价，三家 190、210、199。' });
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'asking');
  await expect(lineOf(page)).toHaveAccessibleName('研究员：三家春茶价格，正在询问元');
  await shot(page, '19-正在询问元');
  await botRow(page, '研究员').click();
  await expect(cards(page).locator('.handoff-state')).toHaveText('正在询问元');
  await noWaiting(page);
  wake.release();
  await expect(answers(page)).toHaveCount(1);
  await expect(answers(page)).toContainText('含税价');
  await expect(answers(page)).toContainText('元答');
  await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
  await expect(log(page)).toContainText('按含税价，三家 190、210、199。');
  // 先后：交来的卡、元答的卡、bot 最后的回话
  const y = topOf;
  expect(await y(answers(page))).toBeGreaterThan(await y(cards(page)));
  expect(await y(log(page).getByText('按含税价，三家 190、210、199。'))).toBeGreaterThan(await y(answers(page)));
  await shot(page, '20-元答的卡');
  await yuanRow(page).click();
  await expect(log(page)).toContainText('研究员查完了，含税价三家都在 200 上下。');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
  await noWaiting(page);
});

test('5 bot 问元、元转给主人：主人答了，元带回去，接着做完', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员问：含税还是不含税？' },
    answerBot(yuan, '含税'), { text: '已告诉研究员：含税。' }, { text: '研究员查完了，按含税价。' });
  R.bot().push(call('ask_yuan', { question: '价格含税还是不含税？' }), { text: '卡在：价格要不要含税。' }, { text: '含税价：190、210、199。' });
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(log(page)).toContainText('研究员问：含税还是不含税？');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'asking');
  // 元把问题转给主人，这不是「等你」的票
  await noWaiting(page);
  await say(page, '含税');
  await expect(log(page)).toContainText('已告诉研究员：含税。');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
  await expect(log(page)).toContainText('研究员查完了，按含税价。');
  await botRow(page, '研究员').click();
  await expect(answers(page)).toHaveCount(1);
  await expect(answers(page)).toContainText('含税');
  await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
  await expect(log(page)).toContainText('含税价：190、210、199。');
  await noWaiting(page);
});

test('6 没做成：卡「没做成」，元说了一句，回执行「没做成」，任务面板在已结束', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员没做成：它没交回任何话。' });
  R.bot().push({ text: 'NO_REPLY' });
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(log(page)).toContainText('研究员没做成：它没交回任何话。');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'failed');
  await expect(lineOf(page)).toHaveAccessibleName('研究员：三家春茶价格，未完成');
  const id = await taskId(lineOf(page));
  await botRow(page, '研究员').click();
  await expect(cards(page)).toHaveAttribute('data-bot-state', 'failed');
  await expect(cards(page).locator('.handoff-state')).toHaveText('未完成');
  await shot(page, '21-没做成');
  await yuanRow(page).click();
  await openTasks(page);
  await expect(ws(page).locator('[data-group="today"]').locator(`[data-row-task="${id}"]`)).toContainText('未完成');
  await expect(ws(page).locator('[data-group="waiting"] [data-row-bot]')).toHaveCount(0);
  await noWaiting(page);
});

test('7 同一个 bot 同时做两件，第三件排队，空出来就做；对话里三张卡按先后', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const g1 = createGate(); const g2 = createGate();
  R.main.push(
    { text: '', toolCalls: [{ name: 'assign_bot', arguments: job('第一件：春茶价格'), id: 'a1' }, { name: 'assign_bot', arguments: job('第二件：夏茶价格'), id: 'a2' }, { name: 'assign_bot', arguments: job('第三件：秋茶价格'), id: 'a3' }] },
    { text: '三件都交出去了。' }, { text: '交回来一件。' }, { text: '又交回来一件。' }, { text: '都交回来了。' });
  R.bot().push({ text: '头两件里的一件做完。', pauseAfterChars: 1, gate: g1 }, { text: '头两件里的另一件做完。', pauseAfterChars: 1, gate: g2 }, { text: '第三件做完。' });
  await say(page, '让研究员查春茶和夏茶的价格');
  await expect(log(page)).toContainText('三件都交出去了。');
  const third = lineOf(page, '第三件');
  await expect(lineOf(page, '第一件')).toHaveAttribute('data-bot-state', 'running');
  await expect(lineOf(page, '第二件')).toHaveAttribute('data-bot-state', 'running');
  await expect(third).toHaveAccessibleName('研究员：第三件：秋茶价格，排队');
  await shot(page, '23-两件在做一件排队');
  await noWaiting(page);
  g1.release();
  await expect(third).toHaveAttribute('data-bot-state', 'done');
  g2.release();
  await expect(lineOf(page, '第一件')).toHaveAttribute('data-bot-state', 'done');
  await expect(lineOf(page, '第二件')).toHaveAttribute('data-bot-state', 'done');
  await botRow(page, '研究员').click();
  await expect(cards(page)).toHaveCount(3);
  for (const [n, title] of ['第一件：春茶价格', '第二件：夏茶价格', '第三件：秋茶价格'].entries()) {
    await expect(cards(page).nth(n)).toContainText(title);
    await expect(cards(page).nth(n)).toHaveAttribute('data-bot-state', 'done');
  }
  await expect(log(page)).toContainText('第三件做完。');
  await noWaiting(page);
});

test('8 主人在 bot 做票时插话：这句是主人的气泡，之后 bot 回话，票照样做完', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const hold = createGate();
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员交回来了。' });
  R.bot().push({ text: '先开始查。', pauseAfterChars: 1, gate: hold }, { text: '收到，按含税价查完了。' });
  await say(page, '让研究员查一下三家春茶的价格');
  await botRow(page, '研究员').click();
  await expect(cards(page).locator('.handoff-state')).toHaveText('进行中');
  await say(page, '价格要含税的');
  await expect(log(page).locator('article').filter({ hasText: '你：' }).filter({ hasText: '价格要含税的' })).toBeVisible();
  hold.release();
  await expect(log(page)).toContainText('收到，按含税价查完了。');
  await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
  });

test('9 归档 bot：它手上排队的票变没做成，元说了一句', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const g1 = createGate();
  R.main.push(
    { text: '', toolCalls: [{ name: 'assign_bot', arguments: job('第一件：春茶价格'), id: 'a1' }, { name: 'assign_bot', arguments: job('第二件：夏茶价格'), id: 'a2' }, { name: 'assign_bot', arguments: job('第三件：秋茶价格'), id: 'a3' }] },
    { text: '三件都交出去了。' }, { text: '研究员被归档了，都没做成。' }, { text: '研究员被归档了，都没做成。' }, { text: '研究员被归档了，都没做成。' });
  R.bot().push({ text: '第一件做完。', pauseAfterChars: 1, gate: g1 }, { text: '第二件做完。', pauseAfterChars: 1, gate: g1 });
  await say(page, '让研究员查春茶和夏茶的价格');
  const third = lineOf(page, '第三件');
  await expect(third).toHaveAttribute('data-bot-state', 'queued');
  const row = botRow(page, '研究员');
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: '归档', exact: true }).click();
  await page.getByRole('menuitem', { name: '确认归档', exact: true }).click();
  await expect(botRow(page, '研究员')).toHaveCount(0);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(log(page)).toContainText('研究员被归档了，都没做成。');
  // 归档了，它的对话打不开：一件活一行字，不是按钮；任务面板里那几行也点不动。
  const dead = log(page).locator('div.taskline-main[data-task-id]');
  await expect(dead).toHaveCount(3);
  await expect(lines(page)).toHaveCount(0);
  await expect(dead.filter({ hasText: '第三件' })).toHaveAttribute('data-bot-state', 'failed');
  await expect(dead.filter({ hasText: '第三件' })).toContainText('未完成');
  await expect(ws(page).locator('div[data-row-bot]')).toHaveCount(3);
  await expect(ws(page).locator('button[data-row-bot]')).toHaveCount(0);
  await shot(page, '24-归档后-没做成');
  await noWaiting(page);
  g1.release();
});

test('10 bot 的票全程不出「等你」「验收」：在做、正在询问元、做完，主线、任务面板、任务钮都没有', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const hold = createGate();
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, { text: '研究员问：含税还是不含税？' },
    answerBot(yuan, '含税'), { text: '已告诉研究员。' }, { text: '研究员查完了。' });
  R.bot().push(call('ask_yuan', { question: '含税吗？' }), { text: '卡在含税。' }, { text: '含税价查好了。', pauseAfterChars: 1, gate: hold });
  await openTasks(page);
  await say(page, '让研究员查一下三家春茶的价格');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'asking');
  await expect(ws(page).locator('[data-row-task]')).toHaveCount(1);
  await noWaiting(page);
  await expect(ws(page).locator('[data-group="running"]')).toHaveCount(1);
  await say(page, '含税');
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'running');
  await noWaiting(page);
  hold.release();
  await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
  await showSettled(page);
  await expect(ws(page).locator('[data-group="today"] [data-row-task]')).toHaveCount(1);
  await noWaiting(page);
  await botRow(page, '研究员').click();
  await expect(ws(page).locator('[data-group="waiting"] [data-row-bot]')).toHaveCount(0);
});

test.describe('11 bot 派工人', () => {
  // 工人慢慢跑 9 秒再做完，足够在它跑的时候断言和截图。
  test.use({ workerScene: 'stream:30:300:10' });
  test('11 bot 做元交来的活时派工人：工人做完前卡一直在做，做完后连汇报一起交回元', async ({ page, yuan }) => {
    const R = await setup(page, yuan);
    R.main.push(call('assign_bot', job()), { text: '交给研究员了。' }, { text: '研究员让工人跑完了：结果已经交回来。' });
    R.bot().push(call('dispatch_task', { title: '跑春茶价格', goal: '本地替身验收', worker: 'claude-code' }), { text: '派给 Claude Code 去跑了。' });
    await say(page, '让研究员查一下三家春茶的价格');
    await expect(log(page)).toContainText('交给研究员了。');
    const line = lineOf(page);
    await expect(line).toHaveAttribute('data-bot-state', 'running');
    await botRow(page, '研究员').click();
    await expect(log(page)).toContainText('派给 Claude Code 去跑了。');
    const worker = log(page).getByLabel('工人任务：跑春茶价格', { exact: true });
    await expect(worker).toBeAttached();
    await expect(cards(page)).toHaveAttribute('data-bot-state', 'running');
    await expect(cards(page).locator('.handoff-state')).toHaveText('进行中');
    await shot(page, '25-bot派了工人-在做');
    await yuanRow(page).click();
    await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'running');
    await expect(log(page)).not.toContainText('研究员让工人跑完了');
    // 工人做完：卡做完，汇报在 bot 对话里，元转述
    await botRow(page, '研究员').click();
    await expect(cards(page)).toHaveAttribute('data-bot-state', 'done', { timeout: 30000 });
    await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
    await yuanRow(page).click();
    await expect(log(page)).toContainText('研究员让工人跑完了：结果已经交回来。');
    await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'done');
    await expect(lines(page)).toHaveCount(1);
    await noWaiting(page);
    await shot(page, '26-工人做完-交回元');
  });
});

test('12 元给在做的票补一句：bot 对话里多一张「元补充」的卡，在交来的卡下面，做完还是一张', async ({ page, yuan }) => {
  const R = await setup(page, yuan);
  const hold = createGate();
  const steerBot = () => call('steer_bot', { ticket: lastTicket(yuan), text: '价格要含税的' });
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, steerBot, { text: '补给研究员了。' }, { text: '研究员交回来了。' });
  R.bot().push({ text: '先开始查。', pauseAfterChars: 1, gate: hold }, { text: '收到，按含税价查完了。' });
  try {
    await say(page, '让研究员查一下三家春茶的价格');
    await expect(lineOf(page)).toHaveAttribute('data-bot-state', 'running');
    await say(page, '跟研究员说，价格要含税的');
    await expect(log(page)).toContainText('补给研究员了。');
    await botRow(page, '研究员').click();
    const steer = log(page).locator('article.handoff[data-handoff="steer"]');
    await expect(steer).toHaveCount(1);
    await expect(steer.locator('.handoff-head')).toContainText('元补充');
    await expect(steer).toContainText('价格要含税的');
    expect(await topOf(steer)).toBeGreaterThan(await topOf(cards(page)));
    hold.release();
    await expect(log(page)).toContainText('收到，按含税价查完了。');
    await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
    await expect(steer).toHaveCount(1);
  } finally { hold.release(); }
});

test('13 主人停在研究员的对话里，元补一句：不刷新，卡在这一轮还没收时就出现，正在出的字不丢不重', async ({ page, yuan, browser }) => {
  const R = await setup(page, yuan);
  await botRow(page, '研究员').click();
  const hold = createGate();
  const steerBot = () => call('steer_bot', { ticket: lastTicket(yuan), text: '价格要含税的' });
  R.main.push(call('assign_bot', job()), { text: '交出去了。' }, steerBot, { text: '补给研究员了。' }, { text: '研究员交回来了。' });
  const head = '先开始查三家的价格';
  const tail = '，一家一家地看。';
  R.bot().push({ text: head + tail, pauseAfterChars: head.length, gate: hold }, { text: '收到，按含税价查完了。' });
  const steer = log(page).locator('article.handoff[data-handoff="steer"]');
  // 整栏文字里这一段出现几次
  const times = async (part: string) => (await log(page).innerText()).split(part).length - 1;
  const other = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await yuan.open(other);
    await say(other, '让研究员查一下三家春茶的价格');
    await expect(cards(page).locator('.handoff-state')).toHaveText('进行中');
    await expect.poll(() => times(head)).toBe(1);
    await say(other, '跟研究员说，价格要含税的');
    await expect(log(other)).toContainText('补给研究员了。');
    await expect(steer).toHaveCount(1);
    await expect(steer).toContainText('价格要含税的');
    await expect(cards(page).locator('.handoff-state')).toHaveText('进行中');
    expect(await topOf(steer)).toBeGreaterThan(await topOf(cards(page)));
    expect(await times(head)).toBe(1);
    expect(await times(tail)).toBe(0);
    hold.release();
    await expect(cards(page).locator('.handoff-state')).toHaveText('已完成');
    await expect(log(page)).toContainText('收到，按含税价查完了。');
    await expect(steer).toHaveCount(1);
    for (const part of [head + tail, '收到，按含税价查完了。']) expect(await times(part)).toBe(1);
    expect(await times(head)).toBe(1);
    const y = [];
    for (const l of [cards(page), log(page).getByText(head + tail), steer, log(page).getByText('收到，按含税价查完了。')]) y.push(await topOf(l));
    expect(y).toEqual([...y].sort((a, b) => a - b));
  } finally { hold.release(); await other.close(); }
});
