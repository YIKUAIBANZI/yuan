import type { Locator } from '@playwright/test';
import { createGate, expect, test } from './fixture.ts';

const schedule = [
  '**先准备材料，晚上再练。**',
  '',
  '- **9:30** [清单](https://example.org/list) 查缺项。',
  '- **10:00–11:00** [文稿](https://example.org/draft) 把项目中最难解释的决策改成一个具体的例子。',
  '- **19:30-20:20** [提纲](https://example.org/outline) 练项目介绍。',
].join('\n');

// 三个链接正好在各条正文开头。量它们的起点，不依赖时间列用哪种标签或样式。
async function checkSchedule(bubble: Locator) {
  const links = bubble.getByRole('link');
  await expect(links).toHaveText(['清单', '文稿', '提纲']);
  await expect(links.nth(1)).toHaveAttribute('href', 'https://example.org/draft');
  const left = await links.evaluateAll(els => els.map(el => el.getBoundingClientRect().left));
  expect(Math.max(...left) - Math.min(...left)).toBeLessThan(1);
  expect(await bubble.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
}

test('不同长度的时间和时段排成两列，流式、刷新和窄屏都能看清正文', async ({ page, yuan }) => {
  await yuan.open(page);
  const gate = createGate();
  const tail = '\n\n---\n\n要不要留出复盘时间？\n[[留十分钟]] [[先不留]]';
  yuan.llm.plan.push({ text: schedule + tail, pauseAfterChars: schedule.length, gate });
  try {
    await yuan.send(page, '帮我排面试准备时间');
    const live = page.getByLabel('流式回复', { exact: true }).locator('.msg-text');
    await expect(live).toContainText('练项目介绍。');
    await checkSchedule(live);
  } finally { gate.release(); }

  const reply = page.locator('article.msg-yuan').filter({ hasText: '要不要留出复盘时间' });
  const bubbles = reply.locator('.msg-text');
  await expect(bubbles).toHaveCount(2);
  await checkSchedule(bubbles.first());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(bubbles.last()).toHaveText('要不要留出复盘时间？');
  await checkSchedule(bubbles.first());
  await expect(reply.getByRole('group', { name: '选一个回' }).getByRole('button')).toHaveText(['留十分钟', '先不留']);
});

test('普通任务列表里混进一条时间，仍按普通列表读', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '- **方案 A** [初稿](https://example.org/a) 已交。\n- **9:30** [复核](https://example.org/b) 开始。\n- **备选方案进度** 还在跑。' });
  await yuan.send(page, '两个方案和复核进度如何？');
  const reply = page.locator('article.msg-yuan').filter({ hasText: '备选方案进度' });
  await expect(reply.getByRole('listitem')).toHaveText(['方案 A 初稿 已交。', '9:30 复核 开始。', '备选方案进度 还在跑。']);
  const left = await reply.getByRole('link').evaluateAll(els => els.map(el => el.getBoundingClientRect().left));
  expect(Math.max(...left) - Math.min(...left)).toBeGreaterThan(1);
});

test('纯文字多段回复只突出独立短首句，单句和已有强调的回复保持原样', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: [
    '两单都续上了。\n\n一个在跑，另一个等结果。',
    '不用重派。',
    '训练本已交。\n\n还没在 **GPU** 上跑过。',
  ].join('\n\n---\n\n') });
  await yuan.send(page, '现在进度如何？');
  const bubbles = page.locator('article.msg-yuan').filter({ hasText: '两单都续上了' }).locator('.msg-text');
  await expect(bubbles).toHaveCount(3);
  const weight = (el: Locator) => el.evaluate(node => Number(getComputedStyle(node).fontWeight));
  const body = await weight(bubbles.first().locator('p').last());
  expect(await weight(bubbles.first().locator('p').first())).toBeGreaterThan(body);
  expect(await weight(bubbles.nth(1).locator('p'))).toBe(body);
  expect(await weight(bubbles.last().locator('p').first())).toBe(body);
  expect(await weight(bubbles.last().getByText('GPU', { exact: true }))).toBeGreaterThan(body);
});
