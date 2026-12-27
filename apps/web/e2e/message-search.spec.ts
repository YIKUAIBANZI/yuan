// 左栏搜聊过的话：结果在最后一组，点了切到那条对话、滚到那一句。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { sectionOf } from './shared.ts';

const box = (page: Page) => page.locator('#side-search');
const group = (page: Page) => page.locator('.side-group[aria-label="消息"]');
const hits = (page: Page) => group(page).locator('.side-hit');

test('搜到窗口外的旧话：写着哪条对话、谁说的，命中标出来；回车就滚到那一句', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('线索的原');
  await expect(hits(page)).toHaveCount(1);
  await expect(hits(page).locator('.side-msg-conv')).toHaveText('元');
  await expect(hits(page).locator('.side-msg-text')).toHaveText('你：线索的原消息');
  await expect(hits(page).locator('mark')).toHaveText('线索的原');
  await expect(page.locator('[data-message-text]').filter({ hasText: '线索的原消息' })).toHaveCount(0);
  await box(page).press('Enter');
  const said = page.locator('article.msg-banz').filter({ hasText: '线索的原消息' });
  await expect(said).toBeInViewport();
});

test('旁聊里说过的：点了切过去；上下键能走到消息那一组', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.getByRole('button', { name: '旁聊', exact: true }).click();
  // 等切过去再打字，不然这句留在主线的草稿里。
  await expect(page.locator('.side-row[data-conv=main]')).not.toHaveAttribute('aria-current', 'page');
  yuan.llm.plan.push({ text: '蓝鲸最长三十三米' });
  const input = page.locator('form.composer textarea');
  await input.fill('蓝鲸有多长'); await input.press('Enter');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '三十三米' })).toBeVisible({ timeout: 20_000 });
  await page.locator('.side-row[data-conv=main]').click();
  await expect(page.getByRole('combobox', { name: '写给元的消息', exact: true })).toBeVisible();
  await box(page).fill('蓝鲸');
  await expect(hits(page)).toHaveCount(2);
  await expect(hits(page).first().locator('.side-msg-text')).toHaveText('元：蓝鲸最长三十三米');
  await box(page).press('ArrowUp');
  await expect(hits(page).last()).toHaveAttribute('data-active', '');
  await box(page).press('Enter');
  await expect(page.locator('article.msg-banz').filter({ hasText: '蓝鲸有多长' })).toBeInViewport();
  // 收起来的旁聊还搜得到，点了去归档页恢复。
  await box(page).fill('');
  await page.locator('.side-row[data-conv=main]').click();
  await page.evaluate(async () => { const { conversations } = await (await fetch('/api/conversations')).json() as { conversations: { id: string; kind: string }[] };
    await fetch(`/api/conversations/${conversations.find(c => c.kind === 'side')?.id ?? ''}/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); });
  await box(page).fill('蓝鲸');
  await expect(hits(page).first().locator('.side-msg-conv')).toContainText('已归档');
  await hits(page).first().click();
  await expect(sectionOf(page, 'archive')).toBeVisible();
});

test('边打边搜只问最后停下的那个词；拼音没选完不搜；旧结果晚到也不盖新的', async ({ page, yuan }) => {
  await yuan.open(page);
  const asked: string[] = [];
  await page.route('**/api/messages/search?*', async route => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    asked.push(q);
    if (q === '历史占位') await new Promise(r => setTimeout(r, 1500));
    await route.continue().catch(() => undefined);
  });
  await box(page).pressSequentially('历史占', { delay: 20 });
  await expect(hits(page).first()).toBeVisible();
  expect(asked).toEqual(['历史占']);
  await box(page).fill('历史占位');
  await expect.poll(() => asked.at(-1)).toBe('历史占位');
  await box(page).fill('线索的回复');
  await expect(hits(page)).toHaveCount(1);
  await page.waitForTimeout(1700);
  await expect(hits(page).locator('.side-msg-text')).toHaveText('元：线索的回复');
  asked.length = 0;
  await box(page).dispatchEvent('compositionstart');
  await box(page).fill('xian');
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);
  await box(page).fill('线索');
  await box(page).dispatchEvent('compositionend');
  await expect.poll(() => asked).toEqual(['线索']);
});
