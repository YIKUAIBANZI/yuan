// 左右栏用鼠标拖宽度：左栏变宽记得住、双击还原、拖过最窄收起；右栏不再卡在 560，对话栏始终留得下。
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';
import { createGate } from '../../core/test/fakes/fake-llm.ts';

test.use({ viewport: { width: 1600, height: 900 } });

const board = (page: Page) => page.locator('main.board');
const width = (page: Page, selector: string) => page.locator(selector).evaluate(n => n.getBoundingClientRect().width);
const chat = (page: Page) => page.locator('.board-chat').evaluate(n => { const b = n.getBoundingClientRect(); return { left: b.left, width: b.width }; });
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');

// 1600 宽下右栏可能默认就开着：关着才点。
async function openRight(page: Page) {
  if (await board(page).getAttribute('data-workspace') !== 'open') await tasksToggle(page).click();
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
}

/** 真鼠标：在把手中心按下，分多步挪 dx，再松手；held 在松手前跑。 */
async function drag(page: Page, label: string, dx: number, held?: () => Promise<void>) {
  const b = await page.getByRole('separator', { name: label }).boundingBox();
  if (!b) throw new Error(`没找到把手：${label}`);
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  const steps = 12;
  for (let i = 1; i <= steps; i++) await page.mouse.move(x + (dx * i) / steps, y);
  await held?.();
  await page.mouse.up();
}

test('左栏：拖宽 120px、对话栏跟着右移、刷新还在、双击还原 280', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect.poll(() => width(page, 'nav.side')).toBeCloseTo(280, -1);
  const before = { side: await width(page, 'nav.side'), chat: await chat(page) };
  await drag(page, '左栏宽度', 120);
  await expect.poll(async () => Math.abs((await width(page, 'nav.side')) - before.side - 120)).toBeLessThanOrEqual(4);
  await expect.poll(async () => (await chat(page)).left).toBeGreaterThan(before.chat.left + 116);
  const wide = await width(page, 'nav.side');
  await page.reload();
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect.poll(async () => Math.abs((await width(page, 'nav.side')) - wide)).toBeLessThanOrEqual(1);
  await page.getByRole('separator', { name: '左栏宽度' }).dblclick();
  await expect.poll(async () => Math.abs((await width(page, 'nav.side')) - 280)).toBeLessThanOrEqual(1);
});

test('左栏：往左拖过最窄再多 80px 就收起', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await drag(page, '左栏宽度', -(280 - 200 + 80 + 40));
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
});

test('右栏：能拉过 700px，对话栏始终 ≥ 360，甩很远也被挡住', async ({ page, yuan }) => {
  await yuan.open(page);
  await openRight(page);
  await expect.poll(() => width(page, 'aside.workspace')).toBeGreaterThan(300);
  const start = await width(page, 'aside.workspace');
  await drag(page, '右栏宽度', -(750 - start));
  await expect.poll(() => width(page, 'aside.workspace')).toBeGreaterThan(700);
  expect((await chat(page)).width).toBeGreaterThanOrEqual(360);
  await drag(page, '右栏宽度', -2000);
  await expect.poll(async () => (await chat(page)).width).toBeGreaterThanOrEqual(360);
  expect(await width(page, 'aside.workspace')).toBeGreaterThan(700);
});

test('右栏：往右拖过最窄再多 80px 就收起', async ({ page, yuan }) => {
  await yuan.open(page);
  await openRight(page);
  const start = await width(page, 'aside.workspace');
  await drag(page, '右栏宽度', start - 300 + 80 + 40);
  await expect(board(page)).toHaveAttribute('data-workspace', 'closed');
});

// 拖栏宽时字会重新折行，主人正在看的那行得留在原处。
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const fromBottom = (page: Page) => log(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
const height = (l: Locator) => l.evaluate(el => el.scrollHeight);
const latest = (page: Page) => page.getByRole('button', { name: '回到最新' });
// 要能折行的长段落；编号让每段认得出来。
const paragraphs = (tail: string) => Array.from({ length: 24 }, (_, i) => `【${i + 1}】${'拖动栏宽的时候这一段会重新折行，正在看的那一行应该留在屏幕原处不动。'.repeat(5)}`).join('\n\n') + `\n\n${tail}`;

async function openPlain(page: Page, yuan: Yuan) {
  await yuan.open(page);
  // Chromium 自带滚动锚定会盖住毛病，Mac 壳的 WebKit 没有。
  await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
}
async function longChat(page: Page, yuan: Yuan) {
  await openPlain(page, yuan);
  await openRight(page);
  yuan.llm.plan.push({ text: paragraphs('长回复收尾') });
  await yuan.send(page, '说长一点');
  await expect(log(page).locator('article[data-message-id]').getByText('长回复收尾', { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect.poll(() => fromBottom(page)).toBeLessThan(2);
}
const frames = (page: Page) => page.evaluate(() => new Promise<void>(done => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done())), 300)));
async function wheelUp(page: Page, target: Locator, dy: number) {
  await target.hover();
  await page.mouse.wheel(0, -dy);
  await frames(page);
}
/** 记住 floor 下面第一行可见的那个字；量字不量整条消息，一条会比一屏高。 */
async function markChar(scroller: Locator, floor: number) {
  await scroller.evaluate((el, floor) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let i = 0; i < (node.textContent?.length ?? 0); i++) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect();
        if (r.height && r.top >= floor && r.bottom <= el.getBoundingClientRect().bottom) { (window as unknown as { mark: Range }).mark = range; return; }
      }
    }
    throw new Error('屏上没找到字');
  }, floor);
}
const charTop = (page: Page) => page.evaluate(() => (window as unknown as { mark: Range }).mark.getBoundingClientRect().top);

/** 右栏拖宽 260 再拖回来，拖动中和松手后那个字都不许挪。 */
async function expectStill(page: Page, scroller: Locator) {
  const top = await charTop(page);
  for (const [dx, name] of [[-260, '拖宽'], [260, '拖回']] as const) {
    const before = await height(scroller);
    const check = async (when: string) => {
      await frames(page);
      expect.soft(Math.abs(await charTop(page) - top), `${name}${when}，那个字挪了多少`).toBeLessThanOrEqual(2);
    };
    await drag(page, '右栏宽度', dx, async () => {
      await frames(page);
      expect(Math.abs(await height(scroller) - before), '没有重新折行，这条就白测了').toBeGreaterThan(20);
      await check('中途');
    });
    await check('松手后');
  }
}

test('拖右栏：停在长回复中间，正在看的那个字不动', async ({ page, yuan }) => {
  await longChat(page, yuan);
  await wheelUp(page, log(page), (await height(log(page))) / 2);
  await expect(latest(page)).toBeVisible();
  const head = await page.locator('header.chat-head').evaluate(el => el.getBoundingClientRect().bottom);
  await markChar(log(page), head);
  await expectStill(page, log(page));
});

test('拖右栏：贴着底的拖宽后仍贴底', async ({ page, yuan }) => {
  await longChat(page, yuan);
  const before = await height(log(page));
  await drag(page, '右栏宽度', -260);
  await frames(page);
  expect(await height(log(page))).toBeGreaterThan(before + 20);
  expect(await fromBottom(page)).toBeLessThan(2);
  await expect(latest(page)).toHaveCount(0);
});

test('拖右栏：离底不远时对话变宽变矮，之后的新输出不把人拽到底', async ({ page, yuan }) => {
  await longChat(page, yuan);
  await drag(page, '右栏宽度', -260);
  await frames(page);
  const gate = createGate();
  yuan.llm.plan.push({ text: paragraphs('新输出收尾'), pauseAfterChars: 200, gate });
  try {
    await yuan.send(page, '接着说');
    await expect(log(page).getByText('【1】').nth(1)).toBeVisible();
    await expect.poll(() => fromBottom(page)).toBeLessThan(2);
    await wheelUp(page, log(page), 120);
    expect(await fromBottom(page)).toBeGreaterThan(60);
    const before = await height(log(page));
    await drag(page, '右栏宽度', 260);
    await frames(page);
    expect(await height(log(page))).toBeLessThan(before - 20);
    const top = await log(page).evaluate(el => el.scrollTop);
    gate.release();
    await expect(log(page).locator('article[data-message-id]').getByText('新输出收尾', { exact: true })).toBeVisible();
    await frames(page);
    expect(Math.abs(await log(page).evaluate(el => el.scrollTop) - top)).toBeLessThanOrEqual(2);
    expect(await fromBottom(page)).toBeGreaterThan(48);
    await expect(latest(page)).toBeVisible();
  } finally { gate.release(); }
});

test('拖右栏：文件预览滚到中间，正在看的那个字不动', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '长文', [['long-md', '长文.md', paragraphs('长文收尾')]], ['长文.md']);
  await openPlain(page, yuan);
  await openTaskDetail(page, id);
  await page.locator('aside#workspace button.doc-card[data-row-file=long-md]').click();
  const scroller = page.locator('section.file-preview[aria-label="长文.md"] .preview-scroll');
  await expect(scroller.getByText('长文收尾', { exact: true })).toBeAttached();
  await wheelUp(page, scroller, -(await height(scroller)) / 2);
  expect(await scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(200);
  await markChar(scroller, await scroller.evaluate(el => el.getBoundingClientRect().top + 16));
  await expectStill(page, scroller);
});
