// 资料编辑器遇到冲突：选「用磁盘上的」之后，挂着没回的旧保存不再翻出冲突、也不再有旧草稿被存。
import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openConfig } from './shared.ts';

const DISK = '磁盘上别处改的版本';
const putUrl = (url: URL) => url.pathname === '/api/texts/SOUL.md';

async function openSoul(page: Page) {
  const who = page.locator('button.who-main');
  if (await who.getAttribute('aria-pressed') !== 'true') await who.click();
  await openConfig(page);
  await page.locator('#workspace button.profile-card[data-text="SOUL.md"]').click();
  const editor = page.locator('section.text-editor[data-text="SOUL.md"]');
  const area = editor.getByRole('textbox', { name: '人设 内容' });
  await expect(area).toBeVisible();
  return { editor, area, state: editor.locator('.save-state[aria-label=保存状态]'), note: editor.locator('.disk-note') };
}

test('D 第一次保存 409 晚回，回来前又改了第二版；选「用磁盘上的」后输入框是磁盘内容，之后没有第二版的保存，冲突条不再出', async ({ page, yuan }) => {
  await yuan.open(page);
  const puts: { content: string; base: number }[] = [];
  let first: Route | undefined;
  await page.route(putUrl, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const body = route.request().postDataJSON() as { content: string; base_mtime_ms: number };
    puts.push({ content: body.content, base: body.base_mtime_ms });
    if (puts.length === 1) { first = route; return; }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'SOUL.md', content: body.content, mtime_ms: 2000 }) });
  });
  const { area, note } = await openSoul(page);

  await area.fill('第一版');
  await expect.poll(() => puts.length).toBe(1);
  await area.fill('第二版');
  await expect.poll(() => first).toBeDefined();
  await first?.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', disk: { name: 'SOUL.md', content: DISK, mtime_ms: 1000 } }) });
  await expect(note).toBeVisible();

  // 不经鼠标按下（那会先让输入框失焦、先补存一次）：输入框还带着第二版时选。
  await note.getByRole('button', { name: '用磁盘上的', exact: true }).dispatchEvent('click');
  await expect(area).toHaveText(DISK);
  await expect(note).toHaveCount(0);
  // 失焦、返回都会触发补存：之后不能再有带第二版的请求。
  await area.focus(); await area.blur();
  await page.getByRole('button', { name: '返回资料', exact: true }).click();
  await page.waitForTimeout(1500);
  expect(puts).toHaveLength(1);
  expect(puts.some(p => p.content === '第二版')).toBe(false);

});

test('E 选了「用磁盘上的」后再改一个字：按磁盘版本号正常保存，显示已保存', async ({ page, yuan }) => {
  await yuan.open(page);
  const puts: { content: string; base: number; force?: boolean }[] = [];
  await page.route(putUrl, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const body = route.request().postDataJSON() as { content: string; base_mtime_ms: number; force?: boolean };
    puts.push({ content: body.content, base: body.base_mtime_ms, force: body.force });
    if (puts.length === 1) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', disk: { name: 'SOUL.md', content: DISK, mtime_ms: 1000 } }) });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'SOUL.md', content: body.content, mtime_ms: 2000 }) });
  });
  const { area, state, note } = await openSoul(page);
  await area.fill('我先改的');
  await expect(note).toBeVisible();
  await note.getByRole('button', { name: '用磁盘上的', exact: true }).click();
  await expect(area).toHaveText(DISK);
  await area.fill(`${DISK}！`);
  await expect(state).toHaveAttribute('data-status', 'saved');
  expect(puts).toHaveLength(2);
  expect(puts[1]).toMatchObject({ content: `${DISK}！`, base: 1000 });
  expect(puts[1]?.force).toBeUndefined();
  await expect(note).toHaveCount(0);
});

test('D 鼠标点「用磁盘上的」：点下时失焦补存的那次也是旧底子，它回来的 409 不能再挂出冲突条或改回输入框', async ({ page, yuan }) => {
  await yuan.open(page);
  let n = 0;
  await page.route(putUrl, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    n++;
    if (n === 2) await new Promise(r => setTimeout(r, 600));
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', disk: { name: 'SOUL.md', content: DISK, mtime_ms: 1000 } }) });
  });
  const { area, note } = await openSoul(page);
  await area.fill('我的版本');
  await expect(note).toBeVisible();
  await area.fill('我又改了');
  await note.getByRole('button', { name: '用磁盘上的', exact: true }).click();
  await expect(area).toHaveText(DISK);
  await page.waitForTimeout(1500);
  await expect(note).toHaveCount(0);
  await expect(area).toHaveText(DISK);
  expect(n).toBeLessThanOrEqual(2);
});
