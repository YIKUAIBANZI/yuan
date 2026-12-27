import { test, expect } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { segments, questions } from '../src/prototypes/navigation-fixture.ts';

test.beforeEach(async ({ page }) => {
  page.on('request', request => {
    expect(new URL(request.url()).port).not.toBe('7788');
    expect(new URL(request.url()).pathname.startsWith('/api')).toBe(false);
  });
  await page.goto('/navigation.html');
  await expect(page.locator('nav')).toHaveAttribute('data-active', '41');
});

test('默认 7 点全部落在桌面导航可见区域内', async ({ page }) => {
  const geometry = await page.locator('.proto-aside').evaluate(el => {
    const last = el.querySelector('[data-target="41"]');
    return { bottom: last?.getBoundingClientRect().bottom ?? Infinity, limit: el.getBoundingClientRect().bottom };
  });
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.limit);
});

test('三版来回切换保留当前段，5/7/9 点窗口能跳到对应正文', async ({ page }) => {
  for (const variant of ['paged', 'centered']) {
    await page.locator(`[data-variant="${variant}"][role="tab"]`).click();
    for (const size of [5, 7, 9]) {
      await page.getByLabel('点数', { exact: true }).selectOption(String(size));
      await page.locator('nav').focus();
      await page.keyboard.press('Home');
      await expect(page.locator('nav')).toHaveAttribute('data-active', '0');
      await expect(page.locator('[data-target]')).toHaveCount(size);
      await page.locator(`[data-target="${size - 1}"]`).click();
      await expect(page.locator('nav')).toHaveAttribute('data-active', String(size - 1));
      const top = await page.locator(`.proto-segment[data-index="${size - 1}"]`).evaluate(el => el.getBoundingClientRect().top - (el.parentElement?.getBoundingClientRect().top ?? 0));
      expect(Math.abs(top)).toBeLessThan(2);
    }
  }
  await page.getByRole('tab', { name: 'C · 时间刻度 + 按天' }).click();
  await expect(page.locator('nav')).toHaveAttribute('data-active', '8');
  await page.getByRole('tab', { name: 'A · 翻页点' }).click();
  await expect(page.locator('[aria-current="location"]')).toHaveAttribute('data-target', '8');
});

test('滚动双向联动、键盘逐段与边界、回到最新', async ({ page }) => {
  await page.locator('nav').focus();
  await page.keyboard.press('Home');
  await expect(page.locator('nav')).toHaveAttribute('data-active', '0');
  await page.locator('nav').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('nav')).toHaveAttribute('data-active', '0');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('nav')).toHaveAttribute('data-active', '1');
  await page.locator('.proto-transcript').evaluate(el => {
    const section = el.querySelector<HTMLElement>('[data-index="17"]');
    if (section) el.scrollTop = section.offsetTop;
  });
  await expect(page.locator('nav')).toHaveAttribute('data-active', '17');
  await expect(page.locator('[aria-current="location"]')).toHaveAttribute('data-target', '17');
  await page.locator('.proto-transcript').evaluate(el => {
    const section = el.querySelector<HTMLElement>('[data-index="2"]');
    if (section) el.scrollTop = section.offsetTop;
  });
  await expect(page.locator('nav')).toHaveAttribute('data-active', '2');
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(page.locator('nav')).toHaveAttribute('data-active', '41');
});

test('早期正文初始不存在，补载不挪当前阅读位置，快速改目标以最后一次为准', async ({ page }) => {
  await expect(page.locator('.proto-segment')).toHaveCount(7);
  const before = await page.locator('[data-index="41"]').evaluate(el => el.getBoundingClientRect().top);
  await page.getByRole('button', { name: '加载更早 7 段', exact: true }).click();
  await expect(page.locator('.proto-segment')).toHaveCount(14);
  const after = await page.locator('[data-index="41"]').evaluate(el => el.getBoundingClientRect().top);
  expect(Math.abs(after - before)).toBeLessThan(2);
  await page.locator('nav').focus();
  await page.keyboard.press('Home');
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('第 42 / 42');
  // 等最早请求的模拟加载也结束，防止过期请求把最新位置拉走。
  await page.waitForTimeout(180);
  await expect(page.locator('nav')).toHaveAttribute('data-active', '41');
});

test('时间刻度保留真实间隔，按天列表重复话题逐段可选并加载早期正文', async ({ page }) => {
  await page.getByRole('tab', { name: 'C · 时间刻度 + 按天' }).click();
  const ratios = await page.locator('[data-day]').evaluateAll(els => els.map(el => Number((el as HTMLElement).style.getPropertyValue('--position'))));
  const gaps = ratios.slice(1).map((x, i) => Math.round((x - (ratios[i] ?? 0)) * 1000));
  expect(new Set(gaps).size).toBeGreaterThan(2);
  await page.locator('[data-day="2026-11-23"]').click();
  await expect(page.locator('.proto-day-row')).toHaveCount(4);
  await page.locator('[data-target="0"]').click();
  await expect(page.locator('nav')).toHaveAttribute('data-active', '0');
  await expect(page.locator('.proto-segment')).toHaveCount(42);
  await page.locator('[data-target="1"]').click();
  await expect(page.locator('nav')).toHaveAttribute('data-active', '1');
  await expect(page.locator('[aria-current="location"]')).toContainText('浏览器登录');
});

test('标签键盘切换与窄屏没有横向溢出', async ({ page }) => {
  await page.getByRole('tab', { name: 'A · 翻页点' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'B · 居中点窗' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: 'C · 时间刻度 + 按天' })).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel('选择日期').selectOption('2026-11-23');
  await page.locator('[data-target="0"]').click();
  await expect(page.locator('nav')).toHaveAttribute('data-active', '0');
});

test('脚本查找题：实际浏览器点击计数与耗时（真人留空）', async ({ page }) => {
  test.setTimeout(180_000);
  test.skip(!process.env.YUAN_NAV_BENCH, '显式设置 YUAN_NAV_BENCH 输出模拟结果');
  const rows = [];
  for (const variant of ['paged', 'centered', 'timeline']) for (const size of [5, 7, 9]) for (const question of questions) {
    await page.goto('/navigation.html');
    await page.locator(`[role="tab"][data-variant="${variant}"]`).click();
    await page.getByLabel('点数', { exact: true }).selectOption(String(size));
    await expect(page.locator('nav')).toHaveAttribute('data-active', '41');
    let clicks = 0;
    const began = performance.now();
    if (question.target === 41) {
      await page.getByRole('button', { name: '回到最新', exact: true }).click();
      clicks++;
    } else {
      if (variant === 'timeline') {
        const targetDay = segments[question.target]?.day ?? '';
        if (!(await page.locator(`[data-target="${question.target}"]`).count())) {
          await page.locator(`[data-day="${targetDay}"]`).click();
          clicks++;
        }
      } else {
        while (!(await page.locator(`[data-target="${question.target}"]`).count())) {
          const previous = await page.locator('nav').getAttribute('data-active');
          if (variant === 'centered') await page.locator('[data-target]').first().click();
          else await page.locator('[data-action="previous"]').click();
          clicks++;
          await expect(page.locator('nav')).not.toHaveAttribute('data-active', previous ?? '');
        }
      }
      await page.locator(`[data-target="${question.target}"]`).click();
      clicks++;
    }
    await expect(page.locator('nav')).toHaveAttribute('data-active', String(question.target));
    const aligned = await page.locator(`.proto-segment[data-index="${question.target}"]`).evaluate(el => Math.abs(el.getBoundingClientRect().top - (el.parentElement?.getBoundingClientRect().top ?? 0)) < 2);
    expect(aligned).toBe(true);
    rows.push({ variant, size, question: question.title, target: question.target, clicks, scriptMs: Math.round(performance.now() - began), humanMs: null });
  }
  await writeFile(process.env.YUAN_NAV_BENCH ?? '', JSON.stringify({ data: 'synthetic', runsPerCell: 1, rows }, null, 2));
});
