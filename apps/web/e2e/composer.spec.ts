// 输入框：元的主对话里是一行（加号、字、右边一个钮），多行时按钮贴底，挂了文件卡在这一行上面。
import type { Page } from '@playwright/test';
import { createSchedule } from '../../core/src/scheduler/store.ts';
import { quoteBody } from '../src/quote-body.ts';
import { test, expect } from './fixture.ts';

const form = (page: Page) => page.locator('form.composer');
const line = (page: Page) => form(page).locator('.composer-line');
const box = (page: Page) => form(page).getByRole('combobox', { name: '写给元的消息', exact: true });
const add = (page: Page) => line(page).getByRole('button', { name: '添加文件', exact: true });
const send = (page: Page) => line(page).getByRole('button', { name: '发送', exact: true });
const mic = (page: Page) => line(page).getByRole('button', { name: '语音输入', exact: true });

const bounds = async (loc: ReturnType<Page['locator']>) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('没有框');
  return { top: b.y, bottom: b.y + b.height, mid: b.y + b.height / 2 };
};

test.use({ viewport: { width: 1280, height: 800 } });

test('元的输入框是一行：加号、字、右边一个钮；没有模型胶囊；空着是语音，打了字多一个发送', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(line(page)).toBeVisible();
  await expect(form(page).locator('.capsule')).toHaveCount(0);
  await expect(form(page).locator('.composer-top, .composer-bottom, .composer-gap')).toHaveCount(0);
  await expect(line(page).getByRole('button')).toHaveCount(2);
  const [a, b, m] = [await add(page).boundingBox(), await box(page).boundingBox(), await mic(page).boundingBox()];
  if (!a || !b || !m) throw new Error('没有框');
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + 1);
  expect(b.x + b.width).toBeLessThanOrEqual(m.x + 1);
  await expect(send(page)).toHaveCount(0);

  await box(page).fill('在吗');
  await expect(send(page)).toBeVisible();
  // 有草稿也留着话筒，接着口述（q623）。
  await expect(mic(page)).toBeVisible();
  await expect(line(page).getByRole('button')).toHaveCount(3);
  await box(page).fill('');
  await expect(mic(page)).toBeVisible();
});

test('一行字时加号、字、发送竖直居中；三行字时加号和发送贴着字框的下沿', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('在吗');
  await expect(send(page)).toBeVisible();
  const one = { add: await bounds(add(page)), box: await bounds(box(page)), send: await bounds(send(page)) };
  expect(Math.abs(one.add.mid - one.box.mid)).toBeLessThanOrEqual(2);
  expect(Math.abs(one.send.mid - one.box.mid)).toBeLessThanOrEqual(2);

  await box(page).fill('第一行\n第二行\n第三行');
  await expect.poll(async () => (await bounds(box(page))).bottom - (await bounds(box(page))).top).toBeGreaterThan(one.box.bottom - one.box.top + 20);
  // 换字时发送钮重新弹出来（pop-in 从 0.6 倍放大），等它落定再量。
  const gap = async (loc: ReturnType<Page['locator']>) => Math.abs((await bounds(loc)).bottom - (await bounds(box(page))).bottom);
  await expect.poll(() => gap(add(page))).toBeLessThanOrEqual(2);
  await expect.poll(() => gap(send(page))).toBeLessThanOrEqual(2);
});

test('挂了文件：文件卡在这一行上面、同一个框里；发出去后卡消失', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('input[type=file]').setInputFiles({ name: '备忘.txt', mimeType: 'text/plain', buffer: Buffer.from('蓝鲸') });
  const chips = form(page).locator('.composer-row').getByLabel('要发的文件', { exact: true });
  await expect(chips.getByText('备忘.txt')).toBeVisible();
  const row = await form(page).locator('.composer-row').boundingBox();
  const chipBox = await chips.boundingBox();
  const lineBox = await line(page).boundingBox();
  if (!row || !chipBox || !lineBox) throw new Error('没有框');
  expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(lineBox.y + 1);
  expect(chipBox.y).toBeGreaterThanOrEqual(row.y - 1);
  expect(lineBox.y + lineBox.height).toBeLessThanOrEqual(row.y + row.height + 1);
  await box(page).fill('看看这个');

  yuan.llm.plan.push({ text: '看到了' });
  await send(page).click();
  await expect(chips).toHaveCount(0);
});

// Mac 壳的语音桥接换成页面里的替身：命令记下来，事件由用例按原生的顺序发。
const fakeSpeech = (page: Page) => page.addInitScript(() => {
  const w = window as unknown as { __speech: { op: string; sessionId: string }[]; webkit: unknown };
  w.__speech = [];
  w.webkit = { messageHandlers: { yuanSpeech: { postMessage: async (command: { op: string; sessionId: string }) => { w.__speech.push(command); } } } };
});
const speechOps = (page: Page) => page.evaluate(() => (window as unknown as { __speech: { op: string }[] }).__speech.map(c => c.op));
const speak = (page: Page, event: Record<string, unknown>) => page.evaluate(detail => {
  const sessionId = (window as unknown as { __speech: { sessionId: string }[] }).__speech[0]?.sessionId;
  window.dispatchEvent(new CustomEvent('yuan:speech', { detail: { sessionId, ...detail } }));
}, event);
const stopMic = (page: Page) => line(page).getByRole('button', { name: '停止语音输入', exact: true });

const height = async (loc: ReturnType<Page['locator']>) => { const b = await bounds(loc); return b.bottom - b.top; };
const row = (page: Page) => form(page).locator('.composer-row');
const preview = (page: Page) => form(page).locator('.speech-text');
const water = (page: Page) => form(page).locator('canvas.speech-water');
/** 水从第几行画到第几行：有颜色的像素行的跨度。 */
const waterHeight = (page: Page) => water(page).evaluate((el: HTMLCanvasElement) => {
  const { data, width, height } = (el.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, el.width, el.height);
  const rows: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3]) { rows.push(y); break; }
  return rows.length === 0 ? 0 : (rows.at(-1) as number) - (rows[0] as number) + 1;
});

test('听写：点话筒焦点留在框里；预览画在框里，输入框始终一行，停下后多行草稿完整回来', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).focus();
  const one = await height(row(page));
  await mic(page).click();
  await expect(box(page)).toBeFocused();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '帮我看一下' });
  await expect(preview(page)).toHaveText('帮我看一下');
  await expect(box(page)).toHaveValue('');
  expect(Math.abs(await height(row(page)) - one)).toBeLessThanOrEqual(1);
  await box(page).press('Escape');

  const draft = '第一行\n第二行\n第三行';
  await box(page).fill(draft);
  await expect.poll(() => height(row(page))).toBeGreaterThan(one + 20);
  const tall = await height(row(page));
  await page.evaluate(() => { (window as unknown as { __speech: unknown[] }).__speech.length = 0; });
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '再加一句' });
  await expect(preview(page)).toContainText('再加一句');
  await expect(box(page)).toHaveValue(draft);
  await expect.poll(async () => Math.abs(await height(row(page)) - one)).toBeLessThanOrEqual(1);
  await stopMic(page).click();
  await speak(page, { type: 'final', text: '再加一句。' });
  await speak(page, { type: 'end', reason: 'stopped' });
  await expect(box(page)).toHaveValue(`${draft}再加一句。`);
  await expect(preview(page)).toHaveCount(0);
  await expect.poll(async () => Math.abs(await height(row(page)) - tall)).toBeLessThanOrEqual(1);
});

test('听写：声音大时水画得比没声时高', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'level', value: 0 });
  await expect.poll(() => waterHeight(page)).toBeGreaterThan(0);
  const quiet = await waterHeight(page);
  await speak(page, { type: 'level', value: 0.9 });
  await expect.poll(() => waterHeight(page)).toBeGreaterThan(quiet * 2);
});

test('听写：说得很长时最后几个字仍在框里看得见，输入框还是一行', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  const one = await height(row(page));
  await mic(page).click();
  await speak(page, { type: 'ready' });
  const text = `${'这是一段很长的口述'.repeat(30)}最后几个字`;
  await speak(page, { type: 'partial', text });
  await expect(preview(page)).toHaveText(text);
  const right = async (loc: ReturnType<Page['locator']>) => { const b = await loc.boundingBox(); if (!b) throw new Error('没有框'); return b.x + b.width; };
  // 预览自己会裁掉出界的字，量它比量画布更严。
  const clip = form(page).locator('.speech-tail');
  expect(await right(clip)).toBeLessThanOrEqual(await right(water(page)));
  await expect.poll(async () => await right(form(page).locator('.speech-said')) - await right(clip)).toBeLessThanOrEqual(1);
  expect(Math.abs(await height(row(page)) - one)).toBeLessThanOrEqual(1);
});

test('听写中按回车：先停，字落进草稿后发出去', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).focus();
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '帮我看一下' });
  await expect(stopMic(page)).toBeVisible();
  await box(page).press('Enter');
  expect(await speechOps(page)).toEqual(['start', 'finish']);
  await speak(page, { type: 'final', text: '帮我看一下今天的任务。' });
  await speak(page, { type: 'end', reason: 'stopped' });
  await expect(page.locator('.msg-text').getByText('帮我看一下今天的任务。', { exact: true })).toBeVisible();
  await expect(box(page)).toHaveValue('');
});

test('听写中按 Esc：作废这次，原草稿不动、不发', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).fill('已经打的字');
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '不要了' });
  await expect(stopMic(page)).toBeVisible();
  await box(page).press('Escape');
  expect(await speechOps(page)).toEqual(['start', 'cancel']);
  await speak(page, { type: 'final', text: '不要了。' });
  await expect(mic(page)).toBeVisible();
  await expect(box(page)).toHaveValue('已经打的字');
  await expect(page.locator('.msg-text').getByText('不要了', { exact: false })).toHaveCount(0);
});

// 草稿按「窗口 + 对话」记：几个看板窗口开着同一条对话，谁也不改谁的。
const chips = (page: Page) => form(page).getByLabel('要发的文件', { exact: true });
const attach = (page: Page, name: string) => form(page).locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(name) });
/** 附件先落盘、整条草稿才写：等它记进浏览器了再刷新或关页。 */
const kept = (page: Page, ...words: string[]) => expect.poll(() => page.evaluate(list => {
  const rows = Object.keys(localStorage).filter(k => k.startsWith('yuan.draft:')).map(k => localStorage.getItem(k) as string);
  return rows.some(row => list.every(word => row.includes(word)));
}, words)).toBe(true);
const holds = async (page: Page, text: string, file: string) => {
  await expect(box(page)).toHaveValue(text);
  await expect(chips(page).getByRole('listitem')).toHaveText([new RegExp(file.replace('.', '\\.'))]);
};

test('两页同一对话各写各的字和附件，各自刷新后还是自己的', async ({ page, yuan, context }) => {
  await yuan.open(page);
  const other = await context.newPage();
  await yuan.open(other);
  await box(page).fill('甲页写的');
  await attach(page, '甲.txt');
  await kept(page, '甲页写的', '甲.txt');
  await box(other).fill('乙页写的');
  await attach(other, '乙.txt');
  await kept(other, '乙页写的', '乙.txt');
  await holds(page, '甲页写的', '甲.txt');
  await holds(other, '乙页写的', '乙.txt');
  await page.reload();
  await holds(page, '甲页写的', '甲.txt');
  await other.reload();
  await holds(other, '乙页写的', '乙.txt');
});

test('关掉一页后新开的页接得住草稿和附件', async ({ page, yuan, context }) => {
  await yuan.open(page);
  await box(page).fill('关页前写了一半');
  await attach(page, '半截.txt');
  await kept(page, '关页前写了一半', '半截.txt');
  await page.close();
  const next = await context.newPage();
  await yuan.open(next);
  await holds(next, '关页前写了一半', '半截.txt');
});

test('复制标签页：两页各有一份，改复制出来的那页不动原来的', async ({ page, yuan, context }) => {
  await yuan.open(page);
  await box(page).fill('原页写的');
  await attach(page, '原.txt');
  await kept(page, '原页写的', '原.txt');
  // window.open 和「复制标签页」一样，把 sessionStorage 一起带过去。
  const [copy] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => { window.open(location.href); })]);
  await holds(copy, '原页写的', '原.txt');
  await box(copy).fill('复制页改过的');
  await kept(copy, '复制页改过的');
  await holds(page, '原页写的', '原.txt');
  await page.reload();
  await holds(page, '原页写的', '原.txt');
  await copy.reload();
  await holds(copy, '复制页改过的', '原.txt');
});

test('一页把草稿发走：接过同一份的另一页跟着清空，刷新后哪页都不冒出来', async ({ page, yuan, context }) => {
  await yuan.open(page);
  await box(page).fill('只该发一次的话');
  await attach(page, '一次.txt');
  await kept(page, '只该发一次的话', '一次.txt');
  const other = await context.newPage();
  await yuan.open(other);
  await holds(other, '只该发一次的话', '一次.txt');
  yuan.llm.plan.push({ text: '收到一次' });
  await send(page).click();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '收到一次' })).toBeVisible();
  await expect(box(other)).toHaveValue('');
  await expect(chips(other)).toHaveCount(0);
  for (const each of [other, page]) {
    await each.reload();
    await expect(each.locator('article.msg-banz').filter({ hasText: '只该发一次的话' })).toBeVisible();
    await expect(box(each)).toHaveValue('');
    await expect(chips(each)).toHaveCount(0);
  }
});

test('升级前记下的草稿（字、文件夹、引用、附件）刷新后都还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('yuan', 1);
      request.onupgradeneeded = () => { request.result.createObjectStore('files'); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>(resolve => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put([new File(['旧'], '旧附件.txt')], 'draft:main');
      tx.oncomplete = () => resolve();
    });
    db.close();
    localStorage.setItem('yuan.drafts', JSON.stringify({ main: '升级前写的字' }));
    localStorage.setItem('yuan.draft-folders', JSON.stringify({ main: [{ key: 'k1', name: '旧文件夹', ref: { path: '/tmp/旧文件夹', label: '~/旧文件夹' } }] }));
    localStorage.setItem('yuan.draft-reply', JSON.stringify({ conv: 'main', reply: { eventId: 'evt-old', threadId: null, mine: false, quote: '升级前引的那句' } }));
  });
  const upgraded = async () => {
    await page.reload();
    await expect(box(page)).toHaveValue('升级前写的字');
    await expect(form(page).locator('.composer-reply')).toContainText('升级前引的那句');
    await expect(chips(page).getByRole('listitem')).toHaveText([/旧文件夹/, /旧附件\.txt/]);
  };
  await upgraded();
  await upgraded();
});

test('更早只有一份的草稿归到打开时停着的那条', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.evaluate(() => localStorage.setItem('yuan.draft', JSON.stringify('最早那版写的字')));
  await page.reload();
  await expect(box(page)).toHaveValue('最早那版写的字');
});

// 超了上限：字一个不少地留在框里，说超了多少，发不出去。
const tooLong = (page: Page, over: number) => form(page).getByText(`超出 ${over} 字，最多 20000 字`, { exact: true });
const posts = (page: Page) => {
  const seen: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/messages') seen.push((r.postDataJSON() as { text: string }).text); });
  return seen;
};

test('两万字能发；两万零一字不能发，说超了几个字，一个字不少', async ({ page, yuan }) => {
  await yuan.open(page);
  const sent = posts(page);
  await box(page).fill('字'.repeat(20_001));
  await expect(tooLong(page, 1)).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await box(page).press('Enter');
  expect((await box(page).inputValue()).length).toBe(20_001);

  await box(page).fill('字'.repeat(20_000));
  await expect(tooLong(page, 1)).toHaveCount(0);
  expect(sent).toEqual([]);
  yuan.llm.plan.push({ text: '长的收到了' });
  await send(page).click();
  await expect(box(page)).toHaveValue('');
  await expect.poll(() => sent.map(t => t.length)).toEqual([20_000]);
});

test('带着引用时，引的那段一起算进两万字', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: '这句拿来引用' });
  await yuan.send(page, '说一句');
  const bubble = page.locator('article.msg-yuan').filter({ hasText: '这句拿来引用' });
  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await expect(form(page).locator('.composer-reply')).toContainText('这句拿来引用');
  const sent = posts(page);
  const room = 20_000 - (quoteBody([{ text: '这句拿来引用', note: '' }], '字').length - 1);
  await box(page).fill('字'.repeat(room + 1));
  await expect(tooLong(page, 1)).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await box(page).press('Enter');
  expect((await box(page).inputValue()).length).toBe(room + 1);
  await box(page).fill('字'.repeat(room));
  await expect(tooLong(page, 1)).toHaveCount(0);
  expect(sent).toEqual([]);
  yuan.llm.plan.push({ text: '连引用一起收到了' });
  await send(page).click();
  await expect.poll(() => sent.map(t => t.length)).toEqual([20_000]);
});

test('定时的提示词写超了：不存、不截断，删到够短自己接着存', async ({ page, yuan }) => {
  const row = createSchedule(yuan.ledger, { name: '长提示词', kind: 'cron', cron: '0 9 * * 1', at: null, prompt: '原来的提示词', next_at: '2030-05-06T01:00:00.000Z' }, new Date());
  const stored = () => (yuan.ledger.db.prepare('SELECT prompt FROM schedules WHERE id=?').get(row.id) as { prompt: string }).prompt;
  await yuan.open(page);
  const toggle = page.locator('.chat-head button[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const pane = page.locator('#workspace');
  await pane.locator('.ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
  await pane.locator(`[data-schedule="${row.id}"]`).click();
  const prompt = pane.getByRole('textbox', { name: '提示词' });
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PATCH') writes.push(r.url()); });

  await prompt.fill('词'.repeat(20_003));
  await expect(pane.getByText('超出 3 字，最多 20000 字', { exact: true })).toBeVisible();
  await prompt.blur();
  await page.waitForTimeout(1200);
  expect(writes).toEqual([]);
  expect(stored()).toBe('原来的提示词');
  expect((await prompt.inputValue()).length).toBe(20_003);

  await prompt.fill('词'.repeat(20_000));
  await expect.poll(() => stored().length).toBe(20_000);
  await expect(pane.getByText(/超出 \d+ 字/)).toHaveCount(0);
});
