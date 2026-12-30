import type { Page } from '@playwright/test';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(`${name}.png`) }); };

// 纯色 PNG，肉眼看得见；不说多大就是 64×64。
const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const solidPng = (w = 64, h = 64) => {
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from([220, 80, 60])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
};

const chips = (page: Page) => page.getByLabel('要发的文件', { exact: true });
const box = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true });
const sendBtn = (page: Page) => page.locator('form.composer').getByRole('button', { name: '发送', exact: true });
const mine = (page: Page) => page.locator('article.msg-banz').last();
const llmText = (yuan: Yuan) => yuan.llm.requests.map(r => r.body).join('\n');
const inboxFiles = (yuan: Yuan): string[] => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  return walk(join(yuan.data, 'workspace', 'inbox'));
};
const dropFile = (page: Page, name: string, body: string) => page.evaluate(({ name, body }) => {
  const dt = new DataTransfer(); dt.items.add(new File([body], name, { type: 'text/plain' }));
  const target = document.querySelector('form.composer');
  for (const type of ['dragenter', 'dragover', 'drop']) target?.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
}, { name, body });

test('选文件：挂上、发出去，气泡里有文件卡，文件进了收件箱，元收到路径', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '看到了' });
  await page.locator('input[type=file]').setInputFiles({ name: '备忘.txt', mimeType: 'text/plain', buffer: Buffer.from('独特词蓝鲸') });
  await expect(chips(page).getByText('备忘.txt')).toBeVisible();
  await shot(page, 'composer-file');
  await box(page).fill('看看这个');
  await sendBtn(page).click();
  await expect(mine(page).locator('.file-card').filter({ hasText: '备忘.txt' })).toBeVisible();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '看到了' })).toBeVisible();
  await expect(chips(page)).toHaveCount(0);
  const saved = inboxFiles(yuan).filter(f => f.endsWith('备忘.txt'));
  expect(saved).toHaveLength(1);
  const [path = ''] = saved;
  expect(readFileSync(path, 'utf8')).toBe('独特词蓝鲸');
  expect(llmText(yuan)).toContain(`[收到文件] ${path}`);
  await shot(page, 'pick-file');
});

test('拖文件进窗口：挂上，能发出去', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '拖进来的收到' });
  await dropFile(page, '拖来的.txt', '拖拽内容');
  await expect(chips(page).getByText('拖来的.txt')).toBeVisible();
  await sendBtn(page).click();
  await expect(mine(page).locator('.file-card').filter({ hasText: '拖来的.txt' })).toBeVisible();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '拖进来的收到' })).toBeVisible();
  expect(inboxFiles(yuan).some(f => f.endsWith('拖来的.txt'))).toBe(true);
  await shot(page, 'drop-file');
});

test('粘贴图片：挂上不进字，不打字直接发，气泡里是缩略图，点开右栏预览', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '图收到' });
  const png = solidPng().toString('base64');
  await box(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, png);
  // 挂在输入框里的是缩略图，真画出来了。
  const tile = chips(page).getByRole('img', { name: 'image.png' });
  await expect(tile).toBeVisible();
  await expect.poll(() => tile.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await shot(page, 'composer-image');
  await expect(box(page)).toHaveValue('');
  await sendBtn(page).click();
  const thumb = mine(page).locator('button.msg-thumb');
  await expect(thumb).toHaveCount(1);
  await expect(thumb.locator('img')).toHaveJSProperty('complete', true);
  await expect.poll(() => thumb.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(mine(page)).not.toContainText('收到文件');
  // 图是后加载出来的，会把版面撑高：对话要跟着贴底，回复不能掉到屏幕外面。
  await expect(page.locator('article.msg-yuan').filter({ hasText: '图收到' })).toBeInViewport();
  await expect(page.getByRole('button', { name: '回到最新' })).toHaveCount(0);
  await shot(page, 'paste-image');
  await thumb.click();
  await expect(page.locator('section.file-preview')).toBeVisible();
  expect(llmText(yuan)).toContain('[元提示：这句话带了 1 张图片');
});

test('输入框里的图点开看大图：整张都在窗口里、不变形、不放大过原尺寸；Esc、点外面、关闭钮都收，图还挂着、草稿还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('看看这几张');
  await page.locator('input[type=file]').setInputFiles([
    { name: '横图.png', mimeType: 'image/png', buffer: solidPng(3000, 1200) },
    { name: '长图.png', mimeType: 'image/png', buffer: solidPng(600, 4000) },
    { name: '一张名字特别特别特别特别特别特别特别特别特别特别特别特别特别特别特别长的小图.png', mimeType: 'image/png', buffer: solidPng() },
  ]);
  await expect(chips(page).locator('li')).toHaveCount(3);
  const { width: vw, height: vh } = page.viewportSize() ?? { width: 0, height: 0 };
  const card = page.locator('dialog.image-sheet[open]');
  const look = async (name: string, ratio: number) => {
    const tile = chips(page).getByRole('button', { name: `预览${name}` });
    await expect.poll(() => tile.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await tile.click();
    await expect(card).toBeVisible();
    await expect(card.locator('.sheet-title')).toHaveText(name);
    await expect(card).toHaveCSS('transform', 'none');
    const b = await card.locator('img').boundingBox();
    if (!b) throw new Error('大图没画出来');
    expect(b.x).toBeGreaterThanOrEqual(0); expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(vw); expect(b.y + b.height).toBeLessThanOrEqual(vh);
    const c = await card.boundingBox();
    expect(b.x - (c?.x ?? 0)).toBeGreaterThanOrEqual(11.5);
    expect(b.width / b.height).toBeCloseTo(ratio, 1);
    return b;
  };
  expect((await look('横图.png', 2.5)).width).toBeGreaterThan(1000);
  await shot(page, 'preview-wide');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  expect((await look('长图.png', 0.15)).height).toBeGreaterThan(550);
  await shot(page, 'preview-tall');
  await page.mouse.click(5, vh / 2);
  await expect(card).toHaveCount(0);
  const long = '一张名字特别特别特别特别特别特别特别特别特别特别特别特别特别特别特别长的小图.png';
  expect((await look(long, 1)).width).toBeCloseTo(64, 0);
  expect((await card.boundingBox())?.width).toBeCloseTo(440, 0);
  await shot(page, 'preview-small');
  await card.getByRole('button', { name: '关闭' }).click();
  await expect(card).toHaveCount(0);
  await expect(chips(page).locator('li')).toHaveCount(3);
  await expect(box(page)).toHaveValue('看看这几张');
});

test('输入框里的图点开后能捏合放大，在框里滚着看', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('input[type=file]').setInputFiles({ name: '横图.png', mimeType: 'image/png', buffer: solidPng(3000, 1200) });
  const tile = chips(page).getByRole('button', { name: '预览横图.png' });
  await expect.poll(() => tile.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await tile.click();
  const view = page.locator('dialog.image-sheet[open] .image-view');
  await expect(page.locator('dialog.image-sheet[open]')).toHaveCSS('transform', 'none');
  const before = await view.boundingBox();
  if (!before) throw new Error('大图没画出来');
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await view.locator('img').boundingBox())?.width ?? 0).toBeGreaterThan(before.width * 2);
  expect(await view.boundingBox()).toEqual(before);
  expect(await view.evaluate(n => n.scrollLeft)).toBeGreaterThan(0);
});

test('元发来的图：对话里直接画出来，点开右栏；文件没了退成「不在了」的卡', async ({ page, yuan }) => {
  const dir = join(yuan.data, 'workspace'); mkdirSync(dir, { recursive: true });
  const path = join(dir, 'douyin-login-qr.png');
  writeFileSync(path, solidPng());
  await yuan.open(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'send_file', arguments: { path } }] }, { text: '二维码在下面' });
  await yuan.send(page, '把登录码发我');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '二维码在下面' })).toBeVisible({ timeout: 20000 });
  const thumb = page.locator('.chat-log button.msg-thumb[aria-label="douyin-login-qr.png"]');
  await expect(thumb).toHaveCount(1);
  await expect(thumb.locator('img')).toHaveJSProperty('complete', true);
  await expect.poll(() => thumb.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  // 不裁：画出来的宽高比和原图一样（64×64）。
  const size = await thumb.locator('img').evaluate((img: HTMLImageElement) => [img.clientWidth, img.clientHeight]);
  expect(size[0]).toBe(size[1]);
  await expect(page.locator('.chat-log .file-card').filter({ hasText: 'douyin-login-qr.png' })).toHaveCount(0);
  await shot(page, 'yuan-image');
  await thumb.click();
  await expect(page.locator('section.file-preview')).toBeVisible();
  await expect(thumb).toHaveAttribute('data-open', 'true');

  // 文件被挪走：重开后不留破图，退成一张写着「不在了」的卡。
  unlinkSync(path);
  await page.reload();
  const card = page.locator('.chat-log .file-card[data-gone]').filter({ hasText: 'douyin-login-qr.png' });
  await expect(card).toContainText('已不存在');
  await expect(page.locator('.chat-log button.msg-thumb[aria-label="douyin-login-qr.png"]')).toHaveCount(0);
  await shot(page, 'yuan-image-gone');
});

test('粘贴文字照旧：字进输入框，没有文件', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).evaluate(el => {
    const dt = new DataTransfer(); dt.setData('text/plain', '一段粘贴的字');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  // 合成的粘贴事件不会自己插字；这里只验没被当成文件吞掉：没 chip，也没被 preventDefault。
  await expect(chips(page)).toHaveCount(0);
  const prevented = await box(page).evaluate(el => {
    const dt = new DataTransfer(); dt.setData('text/plain', 'x');
    const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    el.dispatchEvent(event); return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
  await box(page).focus();
  await page.keyboard.insertText('一段粘贴的字');
  await expect(box(page)).toHaveValue('一段粘贴的字');
  await shot(page, 'paste-text');
});

test('一次挂 11 个：一个都未添加，出一句提示', async ({ page, yuan }) => {
  await yuan.open(page);
  const files = Array.from({ length: 11 }, (_, i) => ({ name: `小${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await page.locator('input[type=file]').setInputFiles(files);
  await expect(page.locator('p.form-error[role=alert]')).toContainText('最多');
  await expect(chips(page)).toHaveCount(0);
  await shot(page, 'over-limit');
});

const dropFolder = (page: Page, name: string) => page.evaluate(name => {
  const file = new File([], name);
  const entry = { isDirectory: true, name, createReader: () => ({ readEntries: (ok: (l: unknown[]) => void) => ok([]) }) };
  const dataTransfer = { types: ['Files'], files: [file], items: [{ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file }] };
  const target = document.querySelector('form.composer');
  for (const type of ['dragenter', 'dragover', 'drop']) { const event = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(event, 'dataTransfer', { value: dataTransfer }); target?.dispatchEvent(event); }
}, name);

test('拖文件夹：挂一块文件夹卡，发出去，元收到路径', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '文件夹收到' });
  await dropFolder(page, '笔记');
  await expect(chips(page).locator('li[data-kind="folder"]').filter({ hasText: '笔记' })).toBeVisible();
  await shot(page, 'drop-folder');
  await sendBtn(page).click();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '文件夹收到' })).toBeVisible();
  await expect(chips(page)).toHaveCount(0);
  expect(llmText(yuan)).toMatch(/\[收到文件夹\] \S*\/笔记/);
});

test('拖空文件：不挂，说一句为什么', async ({ page, yuan }) => {
  await yuan.open(page);
  await dropFile(page, '空.txt', '');
  await expect(page.locator('p.form-error[role=alert]')).toContainText('「空.txt」是空文件');
  await expect(chips(page)).toHaveCount(0);
});
