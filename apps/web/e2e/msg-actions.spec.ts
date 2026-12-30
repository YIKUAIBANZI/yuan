// 消息的悬浮条和右键菜单：回应表情、回复、复制（TECH C7「消息操作」「回复」）。
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const msgOf = (page: Page, text: string) => page.locator('article[data-message-id]').filter({ has: page.locator('[data-message-text]', { hasText: text }) });
const reactMenu = (page: Page) => page.getByRole('menu', { name: '回应', exact: true });
const moreMenu = (page: Page) => page.getByRole('menu', { name: '消息', exact: true });
const reply = (page: Page) => page.locator('form.composer .composer-reply');

/** 主人说一句，元回一句，等回话出现；返回元那句。 */
async function exchange(page: Page, yuan: Yuan, said: string, answer: string): Promise<Locator> {
  yuan.llm.plan.push({ text: answer });
  await yuan.send(page, said);
  const bubble = msgOf(page, answer);
  await expect(bubble).toBeVisible({ timeout: 20000 });
  return bubble;
}
/** 悬停那句，点它旁边的「回应」，等一排表情出来。 */
async function openReact(page: Page, bubble: Locator) {
  await bubble.hover();
  await bubble.getByRole('button', { name: '回应', exact: true }).click();
  await expect(reactMenu(page)).toBeVisible();
}
const reacted = (bubble: Locator, emoji: string) => bubble.locator(`[data-reaction="${emoji}"]`);

test('悬停元的话出悬浮条；点「回应」再点 ❤️：那句下面有小片，刷新还在，点小片收回，刷新后没了', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '今天过得怎么样', '今天一切顺利，没出岔子。');
  const reactBtn = bubble.getByRole('button', { name: '回应', exact: true });
  await expect(reactBtn).toHaveCSS('opacity', '0');
  await bubble.hover();
  await expect(reactBtn).toHaveCSS('opacity', '1');
  await expect(bubble.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await expect(bubble.getByRole('button', { name: '更多', exact: true })).toBeVisible();

  await openReact(page, bubble);
  const put = page.waitForRequest(r => r.method() === 'PUT' && /\/api\/messages\/[^/]+\/reactions$/.test(r.url()));
  await reactMenu(page).getByRole('menuitemcheckbox', { name: '❤️', exact: true }).click();
  expect((await put).postDataJSON()).toEqual({ emoji: '❤️', on: true });
  await expect(reactMenu(page)).toBeHidden();
  await expect(reacted(bubble, '❤️')).toBeVisible();

  await page.reload();
  const again = msgOf(page, '今天一切顺利，没出岔子。');
  await expect(reacted(again, '❤️')).toBeVisible({ timeout: 15000 });

  await reacted(again, '❤️').click();
  await expect(reacted(again, '❤️')).toHaveCount(0);
  await page.reload();
  await expect(msgOf(page, '今天一切顺利，没出岔子。')).toBeVisible({ timeout: 15000 });
  await expect(reacted(msgOf(page, '今天一切顺利，没出岔子。'), '❤️')).toHaveCount(0);
});

test('先点 👍 再点 👎：只剩 👎', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '帮我看看这个想法', '这个想法可行，先做最小的一版。');
  await openReact(page, bubble);
  await reactMenu(page).getByRole('menuitemcheckbox', { name: '👍', exact: true }).click();
  await expect(reacted(bubble, '👍')).toBeVisible();
  await openReact(page, bubble);
  await expect(reactMenu(page).getByRole('menuitemcheckbox', { name: '👍', exact: true })).toHaveAttribute('aria-checked', 'true');
  await reactMenu(page).getByRole('menuitemcheckbox', { name: '👎', exact: true }).click();
  await expect(reacted(bubble, '👎')).toBeVisible();
  await expect(bubble.locator('[data-reaction]')).toHaveCount(1);
  await expect(reacted(bubble, '👍')).toHaveCount(0);
});

test('「更多表情」打开全部表情：点一个就点上并关掉面板', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '来个表情吧', '好，这就来一个表情。');
  await openReact(page, bubble);
  await reactMenu(page).getByRole('button', { name: '更多表情', exact: true }).click();
  await expect(reactMenu(page)).toHaveAttribute('data-mode', 'panel');
  await expect(reactMenu(page).getByRole('tablist', { name: '表情分类' })).toBeVisible();
  await reactMenu(page).getByRole('tab', { name: '活动', exact: true }).click();
  await reactMenu(page).getByRole('button', { name: '🎉', exact: true }).click();
  await expect(reactMenu(page)).toBeHidden();
  await expect(reacted(bubble, '🎉')).toBeVisible();
});

test('右键元的话：菜单有表情那排、回复、复制、时间，Esc 关；右键主人的话没有表情那排', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '右键试一下', '这是元说的一句话。');
  await bubble.locator('[data-message-text]').click({ button: 'right' });
  const menu = moreMenu(page);
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('group', { name: '回应' }).getByRole('menuitemcheckbox')).toHaveCount(6);
  await expect(menu.getByRole('menuitem', { name: '回复', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '复制', exact: true })).toBeVisible();
  await expect(menu.locator('.msg-menu-time')).not.toBeEmpty();
  await expect(bubble).toHaveAttribute('data-menu', '');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(bubble).not.toHaveAttribute('data-menu', '');

  await msgOf(page, '右键试一下').locator('[data-message-text]').click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('group', { name: '回应' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: '回复', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '复制', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});

test('点「更多」：只有复制和时间，没有表情那排和回复', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '点三个点试一下', '三个点里只放复制。');
  await bubble.hover();
  await bubble.getByRole('button', { name: '更多', exact: true }).click();
  const menu = moreMenu(page);
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '复制', exact: true })).toBeVisible();
  await expect(menu.locator('.msg-menu-time')).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  await expect(menu.getByRole('group', { name: '回应' })).toHaveCount(0);
});

test('菜单里「复制」：那句的字进剪贴板，菜单项变「已复制」', async ({ page, yuan, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await yuan.open(page);
  const answer = '要复制的这一句话。';
  const bubble = await exchange(page, yuan, '给我一句话', answer);
  await bubble.locator('[data-message-text]').click({ button: 'right' });
  await moreMenu(page).getByRole('menuitem', { name: '复制', exact: true }).click();
  await expect(moreMenu(page).getByRole('menuitem', { name: '已复制', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(answer);
  await expect(moreMenu(page)).toBeHidden();
});

test('回复：点「回复」输入框上出回复块（有那句的字），Esc 和「取消回复」都能收；发送带 reply_to，主人气泡里的引用点了滚回那句', async ({ page, yuan }) => {
  await yuan.open(page);
  const first = '第一句要被回复的话。';
  const bubble = await exchange(page, yuan, '开个头', first);
  const id = await bubble.getAttribute('data-message-id');

  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await expect(reply(page)).toBeVisible();
  await expect(reply(page)).toContainText(first);
  await page.keyboard.press('Escape');
  await expect(reply(page)).toHaveCount(0);

  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await expect(reply(page)).toBeVisible();
  await reply(page).getByRole('button', { name: '取消回复', exact: true }).click();
  await expect(reply(page)).toHaveCount(0);

  // 把第一句顶出视口，好看出点引用会滚回去。
  for (let i = 0; i < 6; i++) await exchange(page, yuan, `闲聊${i}`, `闲聊回复${i}：${'好'.repeat(120)}`);
  await expect(bubble).not.toBeInViewport();
  await bubble.scrollIntoViewIfNeeded();
  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await expect(reply(page)).toContainText(first);

  yuan.llm.plan.push({ text: '收到。' });
  const post = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/messages'));
  await yuan.send(page, '我接着这句说');
  const body = (await post).postDataJSON() as { text: string; reply_to?: string };
  expect(body.reply_to).toBe(id);
  expect(body.text).toContain(`> ${first}`);
  await expect(reply(page)).toHaveCount(0);

  const mine = page.locator('article.msg-banz').filter({ hasText: '我接着这句说' });
  const quote = mine.locator('.msg-quote-jump');
  await expect(quote).toHaveText(first);
  const original = page.locator(`article[data-message-id="${id}"]`);
  await original.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.locator('[role=log]').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(original).not.toBeInViewport();
  await quote.click();
  await expect(original).toBeInViewport({ timeout: 10000 });
});

test('选中元那句里的几个字再右键「回复」：回复块里只有选中的那段', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '写一串字', '甲乙丙丁戊己庚辛壬癸');
  const at = await bubble.locator('[data-message-text]').evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent?.indexOf('丙丁戊') ?? -1;
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i); range.setEnd(n, i + 3);
      getSelection()?.removeAllRanges(); getSelection()?.addRange(range);
      const r = range.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    throw new Error('没找到那几个字');
  });
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await moreMenu(page).getByRole('menuitem', { name: '回复', exact: true }).click();
  await expect(reply(page)).toBeVisible();
  await expect(reply(page).locator('.composer-reply-quote')).toHaveText('丙丁戊');
});

/** 那句旁边的钮和时间全亮（1）或全灭（0）；toHaveCSS 会等过渡走完。 */
async function expectBar(article: Locator, opacity: '0' | '1') {
  const buttons = article.locator('.msg-bar-btn');
  await expect(buttons).toHaveCount((await article.getAttribute('class'))?.includes('msg-banz') ? 2 : 3);
  for (const button of await buttons.all()) await expect(button).toHaveCSS('opacity', opacity);
  const when = article.locator('time.msg-when');
  await expect(when).toBeVisible();
  await expect(when).toHaveCSS('opacity', opacity);
}
/** 鼠标挪到对话外面。 */
const leave = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true }).hover();

test('悬停一句话钮和时间都亮，鼠标挪开或挪到另一句上就灭：元的和你的都一样', async ({ page, yuan }) => {
  await yuan.open(page);
  const theirs = await exchange(page, yuan, '悬停看一下', '这句用来悬停。');
  const mine = msgOf(page, '悬停看一下');
  for (const [article, other] of [[theirs, mine], [mine, theirs]] as const) {
    await article.locator('[data-message-text]').hover();
    await expectBar(article, '1');
    await leave(page);
    await expectBar(article, '0');
    await article.locator('[data-message-text]').hover();
    await expectBar(article, '1');
    await other.locator('[data-message-text]').hover();
    await expectBar(article, '0');
  }
});

test('鼠标点过气泡里的字再挪开：焦点还在那句上，钮和时间也都灭', async ({ page, yuan }) => {
  await yuan.open(page);
  const theirs = await exchange(page, yuan, '点一下气泡', '这句用来点。');
  for (const article of [theirs, msgOf(page, '点一下气泡')]) {
    await article.locator('[data-message-text]').click();
    await expect(article).toBeFocused();
    await expectBar(article, '1');
    await leave(page);
    await expectBar(article, '0');
  }
});

test('鼠标点开「更多」时条亮着，Esc 关掉、挪开后钮和时间都灭', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '开菜单再关', '这句开一下菜单。');
  await bubble.hover();
  await bubble.getByRole('button', { name: '更多', exact: true }).click();
  await expect(moreMenu(page)).toBeVisible();
  await leave(page);
  await expectBar(bubble, '1');
  await page.keyboard.press('Escape');
  await expect(moreMenu(page)).toBeHidden();
  await leave(page);
  await expectBar(bubble, '0');
});

test('「更多 → 复制」菜单收起后挪开：钮和时间都灭', async ({ page, yuan, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '复制完就走', '这句复制一下。');
  await bubble.hover();
  await bubble.getByRole('button', { name: '更多', exact: true }).click();
  await moreMenu(page).getByRole('menuitem', { name: '复制', exact: true }).click();
  await expect(moreMenu(page)).toBeHidden();
  await bubble.locator('[data-message-text]').hover();
  await expectBar(bubble, '1');
  await leave(page);
  await expectBar(bubble, '0');
});

test('键盘：Tab 到「更多」条亮，回车开菜单、Esc 关掉焦点回到钮上条仍亮，Tab 走开才灭', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '只用键盘', '这句用键盘走到。');
  const more = bubble.getByRole('button', { name: '更多', exact: true });
  await page.getByRole('combobox', { name: '写给元的消息', exact: true }).click();
  await expectBar(bubble, '0');
  for (let i = 0; i < 20 && !await more.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Shift+Tab');
  await expect(more).toBeFocused();
  await expectBar(bubble, '1');
  await page.keyboard.press('Enter');
  await expect(moreMenu(page)).toBeVisible();
  await expectBar(bubble, '1');
  await page.keyboard.press('Escape');
  await expect(moreMenu(page)).toBeHidden();
  await expect(more).toBeFocused();
  await expectBar(bubble, '1');
  await page.keyboard.press('Tab');
  await expect.poll(() => bubble.evaluate(el => el.contains(document.activeElement))).toBe(false);
  await expectBar(bubble, '0');
});

// 只在系统 WebKit 里看得见的毛病：没定位的字淡出后残影留在屏上（透明度已是 0）。这里跑的是 Chromium，只能守住「有定位」这一条。
test('时间是定位过的元素（WebKit 残影的守卫）', async ({ page, yuan }) => {
  await yuan.open(page);
  const bubble = await exchange(page, yuan, '看看时间', '这句看时间。');
  await expect(bubble.locator('time.msg-when')).not.toHaveCSS('position', 'static');
});
