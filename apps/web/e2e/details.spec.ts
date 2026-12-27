// 细节：图到之前先占好位、返回时焦点回原来那一行、盖住整页的层圈住 Tab、捏合只放大图。
import type { Locator, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';

const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const png = (w: number, h: number) => {
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((w + 1) * h, 200))), chunk('IEND', Buffer.alloc(0))]);
};
const size = (l: Locator) => l.evaluate(el => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });

/** 主人发过几张图的一句话，直接落进归档和账本。 */
function seedImages(yuan: Yuan, text: string, images: readonly (readonly [string, number, number])[]) {
  const event = yuan.writer.user(text); yuan.ledger.recordUser(event);
  const dir = join(yuan.data, 'workspace', 'inbox'); mkdirSync(dir, { recursive: true });
  for (const [name, w, h] of images) {
    const path = join(dir, name); const data = png(w, h); writeFileSync(path, data);
    yuan.ledger.db.prepare('INSERT INTO inbound_files (id,inbound_id,path,name,size,created_at) VALUES (?,?,?,?,?,?)').run(`att-${name}`, event.event_id, path, name, data.length, new Date().toISOString());
  }
  yuan.ledger.db.prepare('UPDATE inbound SET processed=1').run();
}

test('图还没到就占好位：到了以后消息一点不动，单张和并排都是', async ({ page, yuan }) => {
  seedImages(yuan, '看这张', [['宽.png', 1600, 900]]);
  seedImages(yuan, '看这几张', [['横.png', 1200, 800], ['竖.png', 600, 1200], ['小.png', 90, 60]]);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/files/*/raw', async route => { await held; await route.continue(); });
  await yuan.open(page);
  const one = page.locator('article.msg-banz').filter({ hasText: '看这张' }).locator('.msg-thumb');
  const many = page.locator('article.msg-banz').filter({ hasText: '看这几张' }).locator('.msg-thumb');
  await expect(many).toHaveCount(3);
  const before = [await size(one), ...await Promise.all([0, 1, 2].map(i => size(many.nth(i))))];
  expect(before).toEqual([[240, 135], [192, 128], [64, 128], [192, 128]]);
  release();
  await expect.poll(() => page.locator('.msg-thumb img').evaluateAll(list => list.every(i => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  expect([await size(one), ...await Promise.all([0, 1, 2].map(i => size(many.nth(i))))]).toEqual(before);
});

const ws = (page: Page) => page.locator('#workspace');
const back = (page: Page) => ws(page).locator('.thread-head').getByRole('button', { name: /^返回/ }).click();
/** 列表里的滑动换页走完，免得点在快照上。 */
const settled = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));

test('从详情返回列表，焦点回到原来那一行：要你处理的事、任务、任务里的文件', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '调研', [['out-a', '甲.md', '# 甲'], ['out-b', '乙.md', '# 乙']], ['甲.md', '乙.md']);
  await yuan.open(page);
  // 等你里不是第一条的那条。
  const item = ws(page).locator('[data-inbox-kind=question]');
  await item.click(); await settled(page);
  await back(page); await settled(page);
  await expect(item).toBeFocused();

  await openTaskDetail(page, id); await settled(page);
  const file = ws(page).locator('[data-row-file=out-b]');
  await file.click(); await settled(page);
  await back(page); await settled(page);
  await expect(file).toBeFocused();
  await back(page); await settled(page);
  await expect(ws(page).locator(`[data-row-task="${id}"]`)).toBeFocused();
});

const inside = (page: Page, box: string) => page.evaluate(sel => document.querySelector(sel)?.contains(document.activeElement) ?? false, box);
/** 往前往后各转一整圈，焦点一直在里面。 */
async function loops(page: Page, box: string) {
  for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 25; i++) {
    await page.keyboard.press(key);
    expect(await inside(page, box), `${key} 第 ${i + 1} 下`).toBe(true);
  }
}

test('放大的预览圈住 Tab，缩回去焦点回到放大那颗', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '调研', [['out-a', '甲.md', '# 甲']], ['甲.md']);
  await yuan.open(page);
  await openTaskDetail(page, id); await settled(page);
  await ws(page).locator('[data-row-file=out-a]').click(); await settled(page);
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await loops(page, '#workspace');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '放大', exact: true })).toBeFocused();
});

test('窄屏抽屉：右栏、左栏开着都圈住 Tab，打字不落到底下；Esc 收起，焦点回到打开它的钮', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await yuan.open(page);
  const board = page.locator('main.board');
  if (await board.getAttribute('data-workspace') === 'open') await page.locator('.ws-close').click();
  const tasks = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  await tasks.click();
  await expect(page.locator('.ws-title')).toBeVisible();
  await loops(page, '#workspace');
  await page.locator('.ws-title').click();
  await page.keyboard.type('字');
  await expect(page.locator('form.composer textarea')).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(board).toHaveAttribute('data-workspace', 'closed');
  await expect(tasks).toBeFocused();

  const expand = page.getByRole('button', { name: '展开侧边栏', exact: true });
  await expand.focus();
  await page.keyboard.press('Enter');
  await expect(board).toHaveAttribute('data-side', 'peek');
  await expect(page.locator('#side-search')).toBeVisible();
  await loops(page, 'nav.side');
  await page.keyboard.press('Escape');
  await expect(board).toHaveAttribute('data-side', 'collapsed');
  await expect(expand).toBeFocused();
});

test('宽屏右栏是并排的一栏，不圈 Tab', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(page.locator('main.board')).toHaveAttribute('data-workspace', 'open');
  await page.locator('.ws-close').focus();
  const out: boolean[] = [];
  for (let i = 0; i < 40; i++) { await page.keyboard.press('Tab'); out.push(!await inside(page, '#workspace')); }
  expect(out).toContain(true);
});

test('预览里捏合：只放大这张图，手指底下那点不动，放到最小就是原来的大小；看板不缩放', async ({ page, yuan }) => {
  seedImages(yuan, '看这张', [['宽.png', 1600, 900]]);
  await yuan.open(page);
  await page.locator('.msg-thumb').click(); await settled(page);
  const img = page.locator('.preview-image');
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1600);
  // 预览是按需加载的一包，来得比右栏晚：图到了再等它停稳，坐标才作数。
  await settled(page);
  const box = async () => { const b = await img.boundingBox(); if (!b) throw new Error('没有图'); return b; };
  const spot = (b: Awaited<ReturnType<typeof box>>) => ({ x: b.x + b.width * .75, y: b.y + b.height / 2 });
  let was = await box();
  let at = spot(was);
  const pinch = (deltaY: number) => page.evaluate(([x, y, deltaY]) => document.elementFromPoint(x as number, y as number)?.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true })), [at.x, at.y, deltaY]);
  // 右栏停稳、捏合接上了再开始：已经最小时再缩一点是空动作，只看接没接住。
  await expect(async () => {
    was = await box(); at = spot(was);
    expect(await pinch(1)).toBe(false);
    expect(await box()).toEqual(was);
  }).toPass({ timeout: 10000 });
  await page.mouse.move(at.x, at.y);
  // 被接住了（返回 false）浏览器才不去缩放整页。
  expect(await pinch(-80)).toBe(false);
  const big = await box();
  expect(big.width).toBeGreaterThan(was.width * 2);
  expect(big.width / big.height).toBeCloseTo(16 / 9, 1);
  expect((at.x - big.x) / big.width).toBeCloseTo(.75, 1);
  await pinch(400);
  expect(await box()).toEqual(was);
  // WebKit 的捏合走它自己的事件，同一套。
  await img.evaluate((el, [x, y]) => {
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 2]] as const) el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: x, clientY: y }));
  }, [at.x, at.y]);
  expect((await box()).width).toBeCloseTo(was.width * 2, 0);
  // 原来的放大照旧能用。
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect(page.locator('section.file-preview')).toHaveAttribute('data-zoom', 'true');
});
