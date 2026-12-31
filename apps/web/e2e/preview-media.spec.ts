import type { Locator, Page } from '@playwright/test';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';

/** 手拼一份 PDF：每页几行英文。仓库不放二进制素材。locked 时挂一段空密码对不上的加密声明，打开就要密码。 */
function pdf(pages: number, locked = false): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids: string[] = [];
  for (let n = 1; n <= pages; n++) {
    const stream = Array.from({ length: 8 }, (_, i) => `BT /F1 18 Tf 40 ${780 - i * 40} Td (Page ${n} line ${i + 1} of the review) Tj ET`).join('\n');
    kids.push(`${objs.length + 1} 0 R`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${objs.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  if (locked) objs.push(`<< /Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -4 >>`);
  const id = '0123456789abcdef'.repeat(2);
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${locked ? ` /Encrypt ${objs.length} 0 R /ID [<${id}> <${id}>]` : ''} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

/** 让浏览器自己录一段两秒的 webm：一块蓝底上走一个白方块。CI 没有 ffmpeg。 */
async function webm(page: Page): Promise<Buffer> {
  const maker = await page.context().newPage();
  const base64 = await maker.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const draw = canvas.getContext('2d') as CanvasRenderingContext2D;
    let frame = 0;
    const paint = () => { draw.fillStyle = '#36c'; draw.fillRect(0, 0, 320, 180); draw.fillStyle = '#fff'; draw.fillRect(frame++ * 4 % 300, 70, 20, 40); };
    paint();
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm;codecs=vp8' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = event => chunks.push(event.data);
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    const ticking = setInterval(paint, 33);
    recorder.start(100);
    // 录像只能按真实时间走。
    await new Promise(resolve => setTimeout(resolve, 2000));
    recorder.stop();
    await stopped;
    clearInterval(ticking);
    const url = await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as string); reader.readAsDataURL(new Blob(chunks)); });
    return url.slice(url.indexOf(',') + 1);
  });
  await maker.close();
  return Buffer.from(base64, 'base64');
}

const rowOf = (page: Page, id: string) => page.locator(`aside#workspace button.doc-card[data-row-file=${id}]`);
const previewOf = (page: Page, name: string) => page.locator(`section.file-preview[aria-label="${name}"]`);
const noteOf = (preview: Locator) => preview.locator('.preview-note');

/** 种一个做完的任务，产出换成真字节，打开看板点进任务详情。 */
async function openFiles(page: Page, yuan: Yuan, files: readonly (readonly [id: string, name: string, body: Buffer | string])[]) {
  const id = seedDoneTask(yuan, '素材', files.map(([fid, name]) => [fid, name, ''] as const), files.map(([, name]) => name));
  for (const [fid, name, body] of files) {
    const path = join(yuan.data, 'workspace', '素材', name);
    writeFileSync(path, body);
    yuan.ledger.db.prepare('UPDATE agent_files SET size=? WHERE id=?').run(statSync(path).size, fid);
  }
  await yuan.open(page);
  await openTaskDetail(page, id);
}

/** 画布上深色点的个数：白纸和没画过的透明画布都是 0。 */
const ink = (canvas: Locator) => canvas.evaluate((el: HTMLCanvasElement) => {
  const data = (el.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, el.width, el.height).data;
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) if ((data[i] as number) < 128 && (data[i + 3] as number) > 200) dark++;
  return dark;
});

/** 眼前顶上是第几张纸的几分之几，和纸现在多宽。 */
const place = (preview: Locator) => preview.locator('.preview-scroll').evaluate(box => {
  const top = box.getBoundingClientRect().top;
  const pages = [...box.querySelectorAll('.pdf-page')].map(p => p.getBoundingClientRect());
  const i = pages.findLastIndex(r => r.top <= top + 1);
  const r = pages[i] as DOMRect;
  return { page: i + 1, at: (top - r.top) / r.height, width: r.width };
});

const video = (el: Locator) => el.evaluate((v: HTMLVideoElement) => ({ time: v.currentTime, paused: v.paused }));
/** 等画面往前走过现在这一刻。 */
async function moving(el: Locator) {
  const from = (await video(el)).time;
  await expect.poll(async () => (await video(el)).time).not.toBe(from);
  expect((await video(el)).paused).toBe(false);
}

test('PDF：页面画得出来，页头的页码跟着滚，选一段能带着原文发给元', async ({ page, yuan }) => {
  await openFiles(page, yuan, [['doc', '复盘.pdf', pdf(5)]]);
  await rowOf(page, 'doc').click();
  const preview = previewOf(page, '复盘.pdf');
  const head = preview.locator('.thread-sub');
  await expect.poll(() => ink(preview.locator('.pdf-page').first().locator('canvas'))).toBeGreaterThan(100);
  await expect(head).toContainText('1 / 5 页');

  const scroll = preview.locator('.preview-scroll');
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(head).toContainText('5 / 5 页');
  await expect.poll(() => ink(preview.locator('.pdf-page').last().locator('canvas'))).toBeGreaterThan(100);
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await expect(head).toContainText('1 / 5 页');

  await preview.locator('.pdf-text span', { hasText: 'Page 1 line 2 of the review' }).click({ clickCount: 3 });
  await preview.getByRole('button', { name: '加到对话' }).click();
  await expect(preview.locator('.quote-text')).toContainText('Page 1 line 2 of the review');
  yuan.llm.plan.push({ text: '好。' });
  await preview.getByLabel('对这份产出说一句').fill('这行改一下');
  await preview.getByLabel('对这份产出说一句').press('Enter');
  const bubble = page.locator('article.msg-banz').filter({ hasText: '这行改一下' });
  await expect(bubble.locator('.msg-quote')).toContainText('Page 1 line 2 of the review');
  await expect.poll(() => (yuan.ledger.db.prepare("SELECT body FROM inbound WHERE body LIKE '关于「复盘.pdf」%'").get() as { body: string } | undefined)?.body)
    .toContain('Page 1 line 2 of the review');
});

test('PDF：放大再缩回，还停在原来那一页的原处', async ({ page, yuan }) => {
  await openFiles(page, yuan, [['doc', '复盘.pdf', pdf(8)]]);
  await rowOf(page, 'doc').click();
  const preview = previewOf(page, '复盘.pdf');
  const head = preview.locator('.thread-sub');
  await expect(head).toContainText('1 / 8 页');
  await preview.locator('.pdf-page').nth(3).evaluate(el => { const box = el.closest('.preview-scroll') as HTMLElement; box.scrollTop = (el as HTMLElement).offsetTop + (el as HTMLElement).offsetHeight * .1; });
  await expect(head).toContainText('4 / 8 页');
  const before = await place(preview);
  expect(before.page).toBe(4);

  await preview.getByRole('button', { name: '放大' }).click();
  await expect.poll(async () => (await place(preview)).width).toBeGreaterThan(before.width * 1.2);
  await expect.poll(async () => (await place(preview)).page).toBe(4);
  expect((await place(preview)).at).toBeCloseTo(before.at, 2);
  await expect(head).toContainText('4 / 8 页');

  await preview.getByRole('button', { name: '缩小' }).click();
  await expect.poll(async () => (await place(preview)).width).toBeCloseTo(before.width, 0);
  await expect.poll(async () => (await place(preview)).page).toBe(4);
  expect((await place(preview)).at).toBeCloseTo(before.at, 2);
  await expect(head).toContainText('4 / 8 页');
});

test('PDF：坏文件说读取失败，有密码的说看不了，都给「在访达中显示」', async ({ page, yuan }) => {
  await openFiles(page, yuan, [['bad', '坏的.pdf', `%PDF-1.7\n${'nope '.repeat(200)}`], ['locked', '加密.pdf', pdf(1, true)]]);
  for (const [id, name, why] of [['bad', '坏的.pdf', '读取失败'], ['locked', '加密.pdf', '文件有密码，无法预览']] as const) {
    await rowOf(page, id).click();
    const preview = previewOf(page, name);
    await expect(noteOf(preview).locator('p')).toHaveText(why);
    await expect(noteOf(preview).getByRole('button', { name: '在访达中显示' })).toBeVisible();
    await preview.getByRole('button', { name: '返回' }).click();
    await expect(preview).toHaveCount(0);
  }
});

test('视频：能播，放大缩回不断，收起右栏就停', async ({ page, yuan }) => {
  await openFiles(page, yuan, [['clip', '演示.webm', await webm(page)]]);
  await rowOf(page, 'clip').click();
  const preview = previewOf(page, '演示.webm');
  const clip = preview.locator('video.preview-video');
  // 录出来只有两秒，循环着放，免得测到一半放完了；静音才许脚本直接播。
  await clip.evaluate((v: HTMLVideoElement) => { v.muted = true; v.loop = true; return v.play(); });
  await moving(clip);
  // 换成另一个元素就是从头放了：在元素上做个记号。
  await clip.evaluate(v => { v.dataset.same = '1'; });
  const narrow = (await clip.boundingBox())?.width ?? 0;

  await preview.getByRole('button', { name: '放大' }).click();
  await expect.poll(async () => (await clip.boundingBox())?.width ?? 0).toBeGreaterThan(narrow);
  await expect(clip).toHaveAttribute('data-same', '1');
  await moving(clip);
  await preview.getByRole('button', { name: '缩小' }).click();
  await expect(page.locator('[data-zoom]')).toHaveCount(0);
  await expect(clip).toHaveAttribute('data-same', '1');
  await moving(clip);

  await page.getByRole('button', { name: '收起右栏' }).click();
  await expect.poll(async () => (await video(clip)).paused).toBe(true);
});

test('视频：放不了的说无法播放，给「在访达中显示」', async ({ page, yuan }) => {
  await openFiles(page, yuan, [['bad', '坏的.mp4', 'not a video '.repeat(300)]]);
  await rowOf(page, 'bad').click();
  const preview = previewOf(page, '坏的.mp4');
  await expect(noteOf(preview).locator('p')).toHaveText('无法播放');
  await expect(noteOf(preview).getByRole('button', { name: '在访达中显示' })).toBeVisible();
  await expect(preview.locator('video')).toHaveCount(0);
});

test('任务详情的缩略卡：PDF 画第一页，视频出画面，坏文件退回扩展名', async ({ page, yuan }) => {
  await openFiles(page, yuan, [
    ['doc', '复盘.pdf', pdf(2)], ['clip', '演示.webm', await webm(page)],
    ['baddoc', '坏的.pdf', 'nope'], ['badclip', '坏的.mp4', 'not a video '.repeat(300)],
  ]);
  const thumb = (id: string) => rowOf(page, id).locator('.out-thumb');

  await rowOf(page, 'doc').scrollIntoViewIfNeeded();
  await expect.poll(async () => await thumb('doc').locator('canvas').count() ? ink(thumb('doc').locator('canvas')) : 0).toBeGreaterThan(5);

  await rowOf(page, 'clip').scrollIntoViewIfNeeded();
  // 把视频这一帧抄到画布上看中间的颜色：蓝底是蓝的。
  await expect.poll(() => thumb('clip').locator('video').evaluate((v: HTMLVideoElement) => {
    if (v.readyState < 2) return false;
    const canvas = Object.assign(document.createElement('canvas'), { width: v.videoWidth, height: v.videoHeight });
    const draw = canvas.getContext('2d') as CanvasRenderingContext2D;
    draw.drawImage(v, 0, 0);
    const [r, , b] = draw.getImageData(10, 10, 1, 1).data;
    return (b as number) > 150 && (r as number) < 100;
  })).toBe(true);

  for (const [id, ext] of [['baddoc', 'PDF'], ['badclip', 'MP4']] as const) {
    await rowOf(page, id).scrollIntoViewIfNeeded();
    await expect(thumb(id).locator('.out-ext')).toHaveText(ext);
    await expect(thumb(id).locator('canvas, video')).toHaveCount(0);
  }
});

test('没碰到 PDF 时不取 pdf 包和后台脚本，打开了才取', async ({ page, yuan }) => {
  const asked: string[] = [];
  // pdf-place 是几行换算，跟着预览页走，不算在内。
  page.on('request', r => { const { pathname } = new URL(r.url()); if (/^\/assets\/(pdf\.worker|pdf-(?!place)|pdfjs-)/.test(pathname)) asked.push(pathname); });
  const id = seedDoneTask(yuan, '文字', [['note', '说明.md', '# 说明\n\n一段话。']], ['说明.md']);
  const other = seedDoneTask(yuan, '版面', [['doc', '复盘.pdf', '']], ['复盘.pdf']);
  writeFileSync(join(yuan.data, 'workspace', '版面', '复盘.pdf'), pdf(1));
  yuan.ledger.db.prepare("UPDATE agent_files SET size=? WHERE id='doc'").run(pdf(1).length);
  await yuan.open(page);
  // 页面空下来会先取好几段代码；排在它后面，等它跑过了再看。
  await page.evaluate(() => new Promise(resolve => requestIdleCallback(resolve, { timeout: 5000 })));
  await openTaskDetail(page, id);
  await rowOf(page, 'note').click();
  await expect(previewOf(page, '说明.md').locator('.preview h1, .preview h2, .preview h3').first()).toBeVisible();
  expect(asked).toEqual([]);

  await previewOf(page, '说明.md').getByRole('button', { name: '返回', exact: true }).click();
  await page.getByRole('button', { name: '返回任务列表' }).click();
  await openTaskDetail(page, other);
  await rowOf(page, 'doc').click();
  await expect(previewOf(page, '复盘.pdf').locator('.pdf-page canvas')).toBeVisible();
  expect(asked.some(p => p.startsWith('/assets/pdf-'))).toBe(true);
  expect(asked.some(p => p.startsWith('/assets/pdf.worker'))).toBe(true);
});
