// 「等你」只有一个数：标题、输入框上方、右栏写的是同一个；右栏开着就不在输入框上方再数一遍。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const card = (page: Page) => page.locator('.waiting-card');
const toggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');

test('几处的数一样；最急的在最前；右栏开着只留那一件', async ({ page, yuan }) => {
  await yuan.open(page);
  if (await toggle(page).getAttribute('aria-pressed') === 'true') await toggle(page).click();
  // 种子里有批准、问、提醒各一件；提醒最早、批准最晚，批准还是排第一。
  await expect(card(page).locator('.waiting-kind')).toHaveText('待批准');
  await expect(card(page).locator('.waiting-more')).toHaveText('还有 2 件');
  await expect(page).toHaveTitle(/3 件事待处理/);
  await expect(card(page).locator('.waiting-next')).toHaveText('下一件');
  await toggle(page).click();
  await expect(page.locator('#workspace section[data-group=waiting] > h3 .ws-count')).toHaveText('3');
  await expect(card(page)).toHaveCount(1);
  await expect(card(page).locator('.waiting-more')).toHaveCount(0);
  await expect(card(page).locator('.waiting-next')).toHaveCount(0);
  // 收起那一件：右栏里还列着，输入框上方就空了，不冒出别的。
  await card(page).getByRole('button', { name: '暂时收起', exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('.waiting-collapsed')).toHaveCount(0);
  await toggle(page).click();
  await expect(card(page).locator('.waiting-more')).toHaveText('还有 2 件');
});
