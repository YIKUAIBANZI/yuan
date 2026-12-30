import type { Locator } from '@playwright/test';
import { test, expect } from './fixture.ts';

test('对话圆点能预览、跳转、补载和跟随正文', async ({ page, yuan }) => {
  await yuan.open(page);
  const rail = page.getByRole('navigation', { name: '对话跳转' });
  const dots = rail.locator('button:has(span)');
  const last = dots.last();
  await expect(last).toHaveAttribute('aria-current', 'location');
  const dot = dots.first();
  await dot.hover();
  const tip = rail.getByRole('tooltip');
  await expect(tip).toContainText('历史占位');
  const title = await tip.locator('strong').innerText();
  await expect(tip).toContainText(title.replace('占位', '回复'));
  await dot.click();
  await expect(page.locator('.msg-banz:focus')).toContainText(title);
  await expect(page.locator('.msg-banz:focus')).toBeInViewport();
  await expect(rail.locator('[aria-current]')).toHaveAccessibleName(new RegExp(title + '$'));
  await rail.locator('[aria-current]').hover();
  await expect(tip).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('dots.png') });
  const tasks = page.locator('.chat-head button[aria-label="任务"]');
  if (await tasks.getAttribute('aria-pressed') === 'true') await tasks.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.board-chat')).toHaveCSS('width', '390px');
  await last.hover();
  await expect(tip).toContainText('历史占位 24');
  await page.screenshot({ path: test.info().outputPath('mobile.png') });
  await last.click();
  await expect(page.locator('.msg-banz:focus')).toContainText('历史占位 24');
  await expect(page.locator('.msg-banz:focus')).toBeInViewport();
  await page.locator('.chat-log').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(last).toHaveAttribute('aria-current', 'location');
});

/** 点轴上露着的头一颗、末一颗，和某一颗离轴上下沿多远。 */
const shown = (rail: Locator) => rail.locator('.turn-track').evaluate(box => {
  const r = box.getBoundingClientRect();
  const names = [...box.querySelectorAll('button')].filter(b => { const y = b.getBoundingClientRect(); return y.top >= r.top - 1 && y.bottom <= r.bottom + 1; }).map(b => b.getAttribute('aria-label') ?? '');
  return { first: names[0]?.split('，')[1], last: names.at(-1)?.split('，')[1] };
});

test('点最上面那颗：它滑到最下面，更早的从上面补进来；再点最下面那颗，后面的滑回来', async ({ page, yuan }) => {
  await yuan.open(page);
  const rail = page.getByRole('navigation', { name: '对话跳转' });
  await expect(rail).not.toContainText('⌃');
  await expect.poll(async () => (await shown(rail)).last).toBe('历史占位 24');
  const { first } = await shown(rail);
  await rail.getByRole('button', { name: new RegExp(`${first}$`) }).click();
  await expect(page.locator('.msg-banz:focus')).toContainText(first as string);
  await expect.poll(async () => (await shown(rail)).last).toBe(first);
  await expect(rail.locator('[aria-current]')).toHaveAccessibleName(new RegExp(`${first}$`));
  // 等它停稳：点一颗还在滑的，落点会偏。
  await page.waitForTimeout(600);
  await rail.getByRole('button', { name: new RegExp(`${first}$`) }).click();
  // 往下只剩十轮，填不满十一颗：滑到底为止。
  await expect.poll(async () => (await shown(rail)).last).toBe('历史占位 24');
});

test('一页页往上翻，用键盘跳到很早的一问', async ({ page, yuan }) => {
  await yuan.open(page);
  const rail = page.getByRole('navigation', { name: '对话跳转' });
  const old = rail.getByRole('button', { name: /历史占位 3$/ });
  await expect.poll(async () => (await shown(rail)).last).toBe('历史占位 24');
  for (let n = 0; n < 4 && await old.count() === 0; n++) {
    const { first } = await shown(rail);
    await rail.getByRole('button', { name: new RegExp(`${first}$`) }).click();
    await expect.poll(async () => (await shown(rail)).last).toBe(first);
    await page.waitForTimeout(600);
  }
  await old.focus();
  await old.press('Enter');
  await expect(page.locator('.msg-banz:focus')).toContainText('历史占位 3');
  await expect(page.locator('.msg-banz:focus')).toBeInViewport();
});

test('点点在对话右边：夹在滚动条和气泡中间，两边都不压；预览往左出，不出窗口', async ({ page, yuan }) => {
  await yuan.open(page);
  const rail = page.getByRole('navigation', { name: '对话跳转' });
  await expect(rail.locator('[aria-current]')).toBeVisible();
  const look = () => page.evaluate(() => {
    const rect = (s: string) => { const r = document.querySelector(s)?.getBoundingClientRect(); if (!r) throw new Error(`没找到 ${s}`); return r; };
    const pane = rect('.board-chat'), dots = rect('.turn-dots'), log = document.querySelector<HTMLElement>('.chat-log');
    const mine = [...document.querySelectorAll('.msg-banz .msg-text')].at(-1)?.getBoundingClientRect();
    if (!mine || !log) throw new Error('没有气泡');
    return { toEdge: pane.right - dots.right, toBubble: dots.left - mine.right, half: dots.left > pane.left + pane.width / 2 };
  });
  const tasks = page.locator('.chat-head button[aria-label="任务"]');
  for (const width of [1100, 1280, 1700]) for (const open of ['true', 'false']) {
    await page.setViewportSize({ width, height: 800 });
    if (await tasks.getAttribute('aria-pressed') !== open) await tasks.click();
    await page.waitForTimeout(500);
    const at = await look();
    expect(at.half).toBe(true);
    expect(at.toEdge).toBeCloseTo(9, 0);
    expect(at.toBubble).toBeGreaterThanOrEqual(-0.5);
    await page.screenshot({ path: test.info().outputPath(`dots-${width}-${open === 'true' ? 'open' : 'closed'}.png`) });
  }
  await rail.locator('[aria-current]').hover();
  const tip = await rail.getByRole('tooltip').boundingBox();
  const box = await rail.boundingBox();
  expect((tip?.x ?? 0) + (tip?.width ?? 0)).toBeLessThanOrEqual((box?.x ?? 0) + 1);
  expect(tip?.x ?? -1).toBeGreaterThanOrEqual(0);
});
