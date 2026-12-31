import type { Locator, Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createGate } from '../../core/test/fakes/fake-llm.ts';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';

// 图片的框贴着图：聊天里你发的、右栏工人交的走同一套（FileCards / .msg-thumb），这里两处各量一遍。
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(`${name}.png`) }); };

// 指定宽高的 PNG：浅色底、深色 6px 边，截图里一眼看得出有没有被裁。
const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const png = (w: number, h: number) => {
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const edge = 6;
  const rows = Array.from({ length: h }, (_, y) => {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) {
      const border = x < edge || y < edge || x >= w - edge || y >= h - edge;
      row.set(border ? [60, 50, 90] : [236, 232, 246], 1 + x * 3);
    }
    return row;
  });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
};

const box = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true });
const sendBtn = (page: Page) => page.locator('form.composer').getByRole('button', { name: '发送', exact: true });
const paste = (page: Page, files: { name: string; data: Buffer }[]) => box(page).evaluate((el, list) => {
  const dt = new DataTransfer();
  for (const f of list) dt.items.add(new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name, { type: 'image/png' }));
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, files.map(f => ({ name: f.name, b64: f.data.toString('base64') })));

type Rect = { x: number; y: number; width: number; height: number };
const rect = (l: Locator) => l.evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
const loaded = async (thumbs: Locator, count: number) => {
  await expect(thumbs).toHaveCount(count);
  for (let i = 0; i < count; i++) await expect.poll(() => thumbs.nth(i).locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
};
/** 每张图：框和图一样大（不剩灰底），画出来的宽高比和原图一样（不裁不压）。 */
const fits = async (thumbs: Locator) => {
  for (let i = 0; i < await thumbs.count(); i++) {
    const thumb = thumbs.nth(i);
    const [outer, inner] = [await rect(thumb), await rect(thumb.locator('img'))];
    expect.soft(Math.abs(outer.width - inner.width), `第 ${i + 1} 张宽`).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(outer.height - inner.height), `第 ${i + 1} 张高`).toBeLessThanOrEqual(1);
    const { natural, drawn } = await thumb.locator('img').evaluate((img: HTMLImageElement) => ({ natural: img.naturalWidth / img.naturalHeight, drawn: img.clientWidth / img.clientHeight }));
    expect.soft(Math.abs(natural - drawn) / natural, `第 ${i + 1} 张比例`).toBeLessThan(0.03);
  }
};
/** 同一处的几张：同一行的一样高、顶对齐，都不出容器。 */
const tidy = async (thumbs: Locator, within: Rect) => {
  const rects: Rect[] = [];
  for (let i = 0; i < await thumbs.count(); i++) rects.push(await rect(thumbs.nth(i)));
  for (const r of rects) {
    expect.soft(r.x).toBeGreaterThanOrEqual(within.x - 1);
    expect.soft(r.x + r.width).toBeLessThanOrEqual(within.x + within.width + 1);
  }
  // 同一行按顶边认：顶边一样的那几张，高也得一样。
  const lines = new Map<number, number[]>();
  for (const r of rects) { const key = Math.round(r.y); lines.set(key, [...(lines.get(key) ?? []), r.height]); }
  for (const heights of lines.values()) expect.soft(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
  return rects;
};

test('你发的图：框贴着图，不出一大块灰；话和下一条都在图下面，不被压住；点开进右栏', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '看到截图了' }, { text: '两张都收到' });
  // 宽截图配一句话：和 Banz 那张一样，图在上、话在下。
  await paste(page, [{ name: '宽截图.png', data: png(1600, 900) }]);
  await box(page).fill('我说的这个');
  await sendBtn(page).click();
  const first = page.locator('article.msg-banz').filter({ hasText: '我说的这个' });
  const thumb = first.locator('button.msg-thumb');
  await loaded(thumb, 1);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '看到截图了' })).toBeVisible();
  await fits(thumb);
  const [image, text] = [await rect(thumb), await rect(first.locator('.msg-text'))];
  // 宽图按宽缩到 240，高跟着比例走。
  expect.soft(Math.round(image.width)).toBe(240);
  expect.soft(Math.round(image.height)).toBe(135);
  expect.soft(text.y).toBeGreaterThanOrEqual(image.y + image.height);
  // 图右边和话的气泡右边对齐（都靠右）。
  expect.soft(Math.abs(image.x + image.width - (text.x + text.width))).toBeLessThanOrEqual(1);

  // 一句带三张（宽、竖、小方图），不配字：一排等高、顶对齐，下一条消息在它下面。
  await paste(page, [{ name: '宽.png', data: png(1600, 900) }, { name: '竖.png', data: png(600, 1200) }, { name: '图标.png', data: png(96, 96) }]);
  await sendBtn(page).click();
  const many = page.locator('article.msg-banz').last().locator('button.msg-thumb');
  await loaded(many, 3);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '两张都收到' })).toBeVisible();
  await fits(many);
  const column = await rect(page.locator('article.msg-banz').last());
  const rects = await tidy(many, column);
  expect.soft(new Set(rects.map(r => Math.round(r.y))).size).toBe(1);
  const reply = await rect(page.locator('article.msg-yuan').filter({ hasText: '两张都收到' }));
  for (const r of rects) expect.soft(reply.y).toBeGreaterThanOrEqual(r.y + r.height);
  await page.locator('article.msg-yuan').filter({ hasText: '两张都收到' }).scrollIntoViewIfNeeded();
  await shot(page, 'chat');

  await thumb.click();
  await expect(page.locator('section.file-preview')).toBeVisible();
  await expect(thumb).toHaveAttribute('data-open', 'true');
});

test.describe('工人交的图', () => {
  test.use({ workerScene: 'plain-doc' });
  test('右栏任务详情：工人没标交付物时，任务目录顶层的图和文档一起是缩略卡，点开看大图', async ({ page, yuan }) => {
    await yuan.open(page);
    const gate = createGate();
    yuan.llm.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '画表情总览', goal: '画几张总览图', worker: 'claude-code' } }], pauseAfterChars: 1, text: '记', gate }, { text: '任务已经记下' });
    await yuan.send(page, '派任务 画表情总览');
    gate.release();
    const line = page.getByLabel('工人任务：画表情总览', { exact: true });
    await expect(line).toBeAttached({ timeout: 20000 });
    const thread = page.getByRole('region', { name: '任务详情：画表情总览', exact: true });
    await line.click();
    await expect(thread.locator('.doc-card').filter({ hasText: '插话机制调研.md' })).toBeVisible({ timeout: 40000 });

    // 工人在任务目录里又交了几张图：两张总览（一宽一竖）、一张显示器图标、一张长图；素材目录里的不算。
    const { ticket_id: ticket, path: doc } = yuan.ledger.db.prepare("SELECT ticket_id, path FROM agent_files WHERE name='插话机制调研.md'").get() as { ticket_id: string; path: string };
    const dir = doc.slice(0, doc.lastIndexOf('/'));
    const add = yuan.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,rel_path,size,created_at) VALUES (?,NULL,?,?,?,?,?,?)');
    for (const [name, w, h] of [['总览-a.png', 1400, 1000], ['总览-b.png', 700, 1400], ['显示器.png', 128, 128], ['长图.png', 900, 1100], ['assets/图标.png', 64, 64]] as const) {
      const data = png(w, h); mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), data);
      add.run(`file-e2e-${name}`, ticket, join(dir, name), name.split('/').at(-1), name, data.length, new Date().toISOString());
    }
    await page.reload();
    await expect(box(page)).toBeVisible({ timeout: 15000 });
    if (!await thread.isVisible()) await page.getByLabel('工人任务：画表情总览', { exact: true }).click();
    const cards = thread.locator('button.doc-card');
    await expect(cards).toHaveCount(5, { timeout: 15000 });
    await expect(thread.locator('button.doc-card[title="图标.png"]')).toHaveCount(0);
    await expect(thread.locator('button.doc-card[title="显示器.png"] .out-thumb img')).toBeVisible();
    await expect(thread.locator('.folder-btn')).toContainText('6 个文件');
    await cards.nth(1).scrollIntoViewIfNeeded();
    await shot(page, 'task');

    await thread.locator('button.doc-card[title="总览-a.png"]').click();
    await expect(page.locator('section.file-preview')).toBeVisible();
  });
});

// 做完的汇报挂的那张图。摆法：账本里停一张结束的票、交一张图，汇报那句拦接口添上；图和文件接口是真的。
async function reported(page: Page, yuan: Yuan, data: Buffer, size: { width: number; height: number }) {
  const ticket = yuan.tickets.dispatch('cover-e2e', { title: '官网首页', goal: '本地替身验收', repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  yuan.tickets.setState(ticket.id, 'ended', 'cancelled');
  yuan.ledger.db.prepare('DELETE FROM report_facts WHERE ticket_id=?').run(ticket.id);
  const path = join(yuan.data, 'workspace', ticket.id, '首页.png');
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data);
  yuan.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,?,?)').run('cover-file', ticket.id, path, '首页.png', data.length, new Date().toISOString());
  const message = { schema_version: 1, event_id: 'mid-cover', type: 'assistant_message', actor: 'yuan', turn_id: 'turn-cover', thread_id: 'thr-main', device_seq: 100000, occurred_at: new Date().toISOString(), text: '首页改好了。',
    report_tickets: [{ id: ticket.id, title: '官网首页', state: 'awaiting', cover: { id: 'cover-file', name: '首页.png', size: data.length, ...size } }] };
  await yuan.open(page);
  await page.route(/\/api\/bootstrap/, route => route.fulfill({ json: {} }));
  await page.route(/\/api\/messages(\?.*)?$/, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(); const body = await response.json() as { messages: object[] };
    body.messages.push(message);
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const bubble = page.locator('article#message-mid-cover');
  await expect(bubble).toBeVisible();
  return { bubble, path };
}

for (const [name, width, height] of [['横图', 1280, 800], ['手机截图', 390, 844]] as const) {
  test(`汇报挂图（${name}）：画在气泡下面、整张不裁，点开进右栏，没有验收和质疑钮`, async ({ page, yuan }) => {
    const { bubble } = await reported(page, yuan, png(width, height), { width, height });
    const thumbs = bubble.locator('.msg-cover .msg-thumb');
    await loaded(thumbs, 1);
    await fits(thumbs);
    expect((await rect(thumbs.first())).y).toBeGreaterThanOrEqual((await rect(bubble.locator('[data-message-text]'))).y + (await rect(bubble.locator('[data-message-text]'))).height);
    await shot(page, name);
    await thumbs.first().click();
    await expect(page.locator('section.file-preview[aria-label="首页.png"]')).toBeVisible();
    await expect(page.getByRole('button', { name: /^(验收|质疑)$/ })).toHaveCount(0);
  });
}

test('汇报挂长截图：只露最上面一截，不压扁；点开进右栏', async ({ page, yuan }) => {
  const { bubble } = await reported(page, yuan, png(600, 3000), { width: 600, height: 3000 });
  const thumbs = bubble.locator('.msg-cover .msg-thumb');
  await loaded(thumbs, 1);
  const frame = await rect(thumbs.first());
  // 按整张缩进 420 高只剩 84 宽；露上面一截的话宽还是给足。
  expect(frame.width).toBeGreaterThan(300);
  expect(frame.height).toBeLessThanOrEqual(421);
  await expect(thumbs.first().locator('img')).toHaveCSS('object-fit', 'cover');
  await expect(thumbs.first().locator('img')).toHaveCSS('object-position', '50% 0%');
  await shot(page, '长图');
  await thumbs.first().click();
  await expect(page.locator('section.file-preview[aria-label="首页.png"]')).toBeVisible();
});

test('汇报挂的图坏了退成能点开的文件卡；文件没了写「已不存在」、点不了', async ({ page, yuan }) => {
  const { bubble, path } = await reported(page, yuan, Buffer.from('不是图'), { width: 1280, height: 800 });
  const card = bubble.locator('.msg-cover .file-card');
  await expect(card).toContainText('首页.png');
  await expect(bubble.locator('.msg-cover img')).toHaveCount(0);
  await card.locator('button.file-main').click();
  await expect(page.locator('section.file-preview[aria-label="首页.png"]')).toBeVisible();
  rmSync(path);
  await page.reload();
  await expect(card).toContainText('已不存在');
  await expect(card.getByRole('button')).toHaveCount(0);
});
