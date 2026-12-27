// Mac 应用里的系统通知和程序坞角标：壳那头用替身，只看看板叫它做了什么。
import type { Page } from '@playwright/test';
import type { NoticeCommand, NoticePermission, NoticeTarget } from '@yuan/shared';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openSettings, sectionOf } from './shared.ts';

type Shell = { __sent: NoticeCommand[]; __permission: NoticePermission; __clicked: NoticeTarget | null };
type Notify = Extract<NoticeCommand, { op: 'notify' }>;
/** 装上假壳。窗口在不在眼前由 sessionStorage 里的 away 说了算，刷新后还在。 */
async function shell(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Shell & { webkit: unknown };
    Object.assign(w, { __sent: [], __permission: 'ask', __clicked: null } satisfies Shell);
    document.hasFocus = () => sessionStorage.getItem('away') === null;
    w.webkit = { messageHandlers: { yuanNotify: { postMessage: async (c: NoticeCommand) => {
      w.__sent.push(c);
      if (c.op === 'notify' && w.__permission === 'ask') w.__permission = 'allowed';
      if (c.op === 'take') { const target = w.__clicked; w.__clicked = null; return target; }
      return c.op === 'badge' ? null : w.__permission;
    } } } };
  });
}
const away = (page: Page) => page.evaluate(() => { sessionStorage.setItem('away', '1'); });
const sent = (page: Page) => page.evaluate(() => (window as unknown as Shell).__sent);
const notified = async (page: Page) => (await sent(page)).filter((c): c is Notify => c.op === 'notify');
const badge = async (page: Page) => (await sent(page)).filter(c => c.op === 'badge').at(-1)?.count ?? null;
const click = (page: Page, open: NoticeTarget) => page.evaluate(target => { (window as unknown as Shell).__clicked = target; window.dispatchEvent(new Event('yuan:notice')); }, open);
const ask = (yuan: Yuan, id: string, question: string) => yuan.ledger.db.prepare("INSERT INTO inbox_items VALUES(?,'question',NULL,?,'open',?)").run(id, JSON.stringify({ question }), new Date().toISOString());
const waitingCount = async (page: Page) => Number(await page.locator('#workspace [data-group=waiting] .ws-count').first().textContent());
/** 头一回打开记过账：之后新来的才说。 */
const settled = (page: Page) => expect.poll(() => page.evaluate(() => localStorage.getItem('yuan.notices'))).not.toBeNull();

test('角标和右栏「等你」同一个数，跟着变', async ({ page, yuan }) => {
  await shell(page);
  await yuan.open(page);
  await expect.poll(() => badge(page)).toBe(await waitingCount(page));
  const before = await waitingCount(page);
  expect(before).toBeGreaterThan(0);
  ask(yuan, 'new-1', '订几点的票？');
  yuan.proxy.cut(); yuan.proxy.restore();
  await expect.poll(() => badge(page), { timeout: 20000 }).toBe(before + 1);
  expect(await waitingCount(page)).toBe(before + 1);
  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  await page.reload();
  await expect.poll(() => badge(page)).toBe(0);
});

test('窗口不在眼前时来了要你答的：说一次，重开不重说；点了落到那件事', async ({ page, yuan }) => {
  await shell(page);
  await yuan.open(page);
  await settled(page);
  expect(await notified(page)).toEqual([]);

  // 在眼前的时候来的，只记下来。
  ask(yuan, 'seen', '看着的时候来的');
  await page.reload();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('yuan.notices'))).toContain('inbox:seen');
  await away(page);
  ask(yuan, 'new-1', '订几点的票？');
  await page.reload();
  await expect.poll(() => notified(page)).toEqual([{ op: 'notify', id: 'inbox:new-1', title: '提醒', body: '待回答 · 工人 问：订几点的票？', open: { kind: 'inbox', id: 'new-1' } }]);
  await page.reload();
  await expect.poll(() => badge(page)).not.toBeNull();
  await page.waitForTimeout(1500);
  expect(await notified(page)).toEqual([]);

  await click(page, { kind: 'inbox', id: 'new-1' });
  await expect(page.locator('#workspace [data-inbox-id="new-1"]')).toContainText('订几点的票？');
  // 事情已经了结的，停在任务页，不落空。
  await click(page, { kind: 'task', id: '早没了' });
  await expect(page.locator('#workspace .ws-tabs')).toBeVisible();
});

test.describe('任务做完', () => {
  test.use({ workerScene: 'plain-doc' });
  test('窗口不在眼前：做完说一次；点了打开那条任务', async ({ page, yuan }) => {
    await shell(page);
    await yuan.open(page);
    await settled(page);
    await away(page);
    const gate = createGate();
    yuan.llm.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '调研插话机制', goal: '写一份调研', worker: 'claude-code' } }], pauseAfterChars: 1, text: '记', gate }, { text: '任务已经记下' });
    await yuan.send(page, '派任务 调研插话机制');
    gate.release();
    await expect.poll(async () => (await notified(page)).map(n => [n.title, n.body]), { timeout: 40000 }).toEqual([['调研插话机制', '已交付']]);
    const [n] = await notified(page);
    if (n) await click(page, n.open);
    await expect(page.locator('#workspace .thread-title')).toHaveText('调研插话机制');
  });
});

test('设置里的「通知」：关了不说、角标照走；未获系统授权时说一句，给去改的地方；搜得到', async ({ page, yuan }) => {
  await shell(page);
  await yuan.open(page);
  await settled(page);
  await page.locator('#side-search').fill('通知');
  await page.getByRole('listbox', { name: '搜索' }).getByRole('group', { name: '设置' }).getByRole('option', { name: /^通知/ }).click();
  const row = sectionOf(page, 'general').locator('[data-setting=notices]');
  const toggle = row.getByRole('switch', { name: '通知' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(row.getByRole('button', { name: '打开系统设置' })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');

  await away(page);
  const before = await badge(page);
  ask(yuan, 'quiet', '关着的时候来的');
  await page.reload();
  await expect.poll(() => badge(page)).toBe((before ?? 0) + 1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('yuan.notices'))).toContain('inbox:quiet');
  expect(await notified(page)).toEqual([]);

  // 再打开，但系统那边拒了。
  await page.evaluate(() => { (window as unknown as Shell).__permission = 'denied'; });
  await openSettings(page, 'general');
  await toggle.click();
  await expect(row).toContainText('未获系统授权');
  await row.getByRole('button', { name: '打开系统设置' }).click();
  expect((await sent(page)).at(-1)).toEqual({ op: 'settings' });
  await page.evaluate(() => { (window as unknown as Shell).__permission = 'allowed'; });
  await expect(row).not.toContainText('未获系统授权', { timeout: 5000 });
});

test('普通浏览器里没有通知：设置里没有这一行，搜也搜不到', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'general');
  await expect(sectionOf(page, 'general').getByRole('group', { name: '主题' }).or(sectionOf(page, 'general').locator('[data-setting=theme]')).first()).toBeVisible();
  await expect(sectionOf(page, 'general').locator('[data-setting=notices]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.locator('#side-search').fill('通知');
  await expect(page.getByRole('listbox', { name: '搜索' }).getByRole('option', { name: /^通知/ })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('yuan.notices'))).toBeNull();
});
