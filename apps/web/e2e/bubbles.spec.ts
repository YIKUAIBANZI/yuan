import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';

// 元一条回复里说了几件事，两件事之间的横线把它断成几个气泡。
const SHOT = '/private/tmp/claude-501/s/404570100000/scratchpad/bubbles-shot';
const LONG = '阅读器首选微信读书，划词翻译最灵敏，Mac 和 iPhone 同步。\n\n想看得舒服就用 Apple Books。\n\n---\n\n感官石的七份我都看完了，核心变化就一点：加了压力触发录音。明天就盯防误触这个最大的坑。\n\n---\n\n面试是哪天？';
const reply = (page: Page, key: string) => page.locator('article.msg-yuan').filter({ hasText: key });

test('回复带横线：断成两个气泡，看不到横线，刷新不变；不带横线的还是一个气泡', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: LONG }, { text: '只有一件事的话' });

  await yuan.send(page, '说两件事');
  const two = reply(page, '阅读器首选微信读书');
  const check = async () => {
    await expect(two.locator('.msg-bubbles .msg-text')).toHaveText(['阅读器首选微信读书，划词翻译最灵敏，Mac 和 iPhone 同步。想看得舒服就用 Apple Books。', '感官石的七份我都看完了，核心变化就一点：加了压力触发录音。明天就盯防误触这个最大的坑。', '面试是哪天？'], { timeout: 20000 });
    await expect(two.locator('hr')).toHaveCount(0);
    expect(await two.innerText()).not.toContain('---');
  };
  await check();

  await yuan.send(page, '再说一件');
  const one = reply(page, '只有一件事的话');
  await expect(one.locator('.msg-text[data-message-text]')).toHaveText('只有一件事的话', { timeout: 20000 });
  await expect(one.locator('.msg-bubbles')).toHaveCount(0);

  await two.hover();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOT}.png` });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOT}-dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });

  await page.reload();
  await check();
  await expect(reply(page, '只有一件事的话').locator('.msg-bubbles')).toHaveCount(0);
});

test('流式中字出到横线之后就已是两个气泡，看不到横线', async ({ page, yuan }) => {
  await yuan.open(page);
  const gate = createGate();
  const head = '第一件事的话\n\n---\n\n第二';
  yuan.llm.plan.push({ text: head + '件事的话', pauseAfterChars: head.length, gate }, { text: 'NO_REPLY' });
  try {
    await yuan.send(page, '流式说两件事');
    const live = page.getByLabel('流式回复', { exact: true });
    await expect(live.locator('.msg-bubbles .msg-text')).toHaveText(['第一件事的话', '第二'], { timeout: 15000 });
    expect(await live.innerText()).not.toMatch(/--/);
    await expect(live.locator('hr')).toHaveCount(0);
  } finally { gate.release(); }
  await expect(reply(page, '第一件事的话').locator('.msg-bubbles .msg-text')).toHaveText(['第一件事的话', '第二件事的话'], { timeout: 20000 });
});
