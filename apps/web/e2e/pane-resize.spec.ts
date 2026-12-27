// 左右栏用鼠标拖宽度：左栏变宽记得住、双击还原、拖过最窄收起；右栏不再卡在 560，对话栏始终留得下。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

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

/** 真鼠标：在把手中心按下，分多步挪 dx，再松手。 */
async function drag(page: Page, label: string, dx: number) {
  const b = await page.getByRole('separator', { name: label }).boundingBox();
  if (!b) throw new Error(`没找到把手：${label}`);
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  const steps = 12;
  for (let i = 1; i <= steps; i++) await page.mouse.move(x + (dx * i) / steps, y);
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
