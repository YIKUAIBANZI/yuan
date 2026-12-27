// 给进行中的任务补话带文件：选、拖、粘都能挂，发出去气泡里看得到，工人拿到路径。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const form = (page: Page) => page.locator('#workspace form.thread-input');
const chips = (page: Page) => form(page).getByLabel('要发的文件', { exact: true });
const give = (page: Page, selector: string, name: string, how: 'drop' | 'paste') => page.evaluate(({ selector, name, how }) => {
  const dt = new DataTransfer(); dt.items.add(new File(['内容'], name, { type: 'text/plain' }));
  const target = document.querySelector(selector);
  if (how === 'paste') target?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  else for (const type of ['dragenter', 'dragover', 'drop']) target?.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
}, { selector, name, how });

test('任务页里挂文件补话', async ({ page, yuan }) => {
  await yuan.open(page);
  const id = await yuan.dispatch(page);
  await page.getByLabel('工人任务：浏览器任务', { exact: true }).click();
  await expect(form(page)).toBeVisible();
  await form(page).locator('input[type=file]').setInputFiles({ name: '稿子.md', mimeType: 'text/markdown', buffer: Buffer.from('第二版') });
  await give(page, '#workspace .thread-body', '拖来的.txt', 'drop');
  await give(page, '#workspace .thread-input .bar-input', '粘来的.txt', 'paste');
  await expect(chips(page).locator('.composer-file')).toHaveCount(3);
  // 拖进右栏的只挂在任务上，不跑到主输入框里。
  await expect(page.locator('form.composer .composer-file')).toHaveCount(0);
  await chips(page).getByRole('button', { name: /粘来的/ }).click();
  await expect(chips(page).locator('.composer-file')).toHaveCount(2);
  await form(page).locator('.bar-input').fill('照这份改');
  await form(page).getByRole('button', { name: '发送', exact: true }).click();
  const said = page.locator('#workspace .said.steer');
  await expect(said.locator('.file-card')).toHaveCount(2);
  await expect(said.locator('.steer-bubble')).toHaveText('照这份改');
  await expect(chips(page)).toHaveCount(0);
  const { text } = yuan.ledger.db.prepare('SELECT text FROM steers WHERE ticket_id=?').get(id) as { text: string };
  const path = /\[收到文件\] (\S+稿子\.md)/.exec(text)?.[1] ?? '';
  expect(path.startsWith(join(yuan.data, 'workspace', 'inbox'))).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe('第二版');
});
