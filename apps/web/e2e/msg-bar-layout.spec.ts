// 气泡旁的动作条（钮和时间）在任何对话栏宽度下都不伸出对话栏被裁掉，也不压到气泡上（TECH C7「消息操作」）。
import { deflateSync } from 'node:zlib';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

type Box = { left: number; right: number; top: number; bottom: number };
type Geometry = { port: Box; tight: boolean; inner: number; bubbles: Box[]; last: Box; parts: (Box & { what: string; clipped: boolean })[] };

const LONG_YUAN = [
  '这件事我分三步看，先说结论：可以做，但第一版只做最小的那一块，别的等你用过再说。',
  '',
  '- 第一步：把对话栏的宽度量清楚，死区里动作条不能再被裁掉；',
  '- 第二步：主人那边的气泡也一样，带图、带渠道标都要排得下；',
  '- 第三步：窄到放不下时间就先收时间，三个钮留着。',
  '',
  '```',
  'const veryLongLineThatShouldScrollInsideTheBubbleInsteadOfPushingTheBarOutOfTheChatLog = computeTheWidthOfEverything(alpha, beta, gamma, delta, epsilon);',
  '```',
  '',
  '连着不断行的一串：' + 'abcdefghij'.repeat(12),
].join('\n');
const SHORT_YUAN = '好。';
const SPLIT_YUAN = '先说第一件：钮要排在气泡旁边。\n\n---\n\n再说第二件：时间要完整地露出来，一个字都不能被切掉，长一点也一样。';
const LONG_MINE = '我想确认一下右栏拉宽以后对话列落在五六百像素那一段时，元那条长消息旁边的三个钮和时间是不是都还完整地露在外面，没有被对话栏的右边缘切成半个字。';
const IMAGE_SAID = '看这张图，旁边的钮和时间也要在';
const CHANNEL_SAID = '从渠道发来的一长句：带着渠道标的时候，时间要再往外让一格，整条还不能伸出对话栏的左边缘被切掉。';

// 64×64 纯色 PNG：发图用。
const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const solidPng = () => {
  const head = Buffer.alloc(13); head.writeUInt32BE(64, 0); head.writeUInt32BE(64, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: 64 }, () => Buffer.from([90, 120, 220])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 64 }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
};

const said = (page: Page, text: string) => page.locator('article[data-acts]').filter({ has: page.locator('[data-message-text]', { hasText: text }) });
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const inner = (page: Page) => page.locator('.chat-column').evaluate(n => {
  const css = getComputedStyle(n);
  return n.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
});

// 等开合、拖宽停稳：对话列连续几帧不动。
async function settle(page: Page) {
  await expect.poll(() => page.evaluate(() => new Promise<boolean>(done => {
    const column = document.querySelector('.chat-column') as HTMLElement;
    const seen: string[] = [];
    const tick = () => {
      const b = column.getBoundingClientRect();
      seen.push(`${b.left},${b.width}`);
      if (seen.length < 6) { requestAnimationFrame(tick); return; }
      done(!column.hasAttribute('data-moving') && seen.every(s => s === seen[0]));
    };
    requestAnimationFrame(tick);
  }))).toBe(true);
}

/** 开着右栏，用键盘拖它的宽度，直到对话列内容区落在 [lo, hi]。 */
async function fitColumn(page: Page, width: number, lo: number, hi: number) {
  await page.setViewportSize({ width, height: 800 });
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  await settle(page);
  const handle = page.getByRole('separator', { name: '右栏宽度', exact: true });
  for (let i = 0; i < 20; i++) {
    const now = await inner(page);
    if (now >= lo && now <= hi) return now;
    // ←：右栏变宽、对话列变窄。
    await handle.press(now > hi ? 'ArrowLeft' : 'ArrowRight');
    await settle(page);
  }
  throw new Error(`对话列内容区量不进 ${lo}–${hi}：${await inner(page)}`);
}

async function geometry(article: Locator): Promise<Geometry> {
  return article.evaluate(a => {
    const box = (e: Element) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    const log = document.querySelector('.chat-log') as HTMLElement;
    const column = log.firstElementChild as HTMLElement;
    const r = log.getBoundingClientRect();
    // 对话栏的滚动口：两边各让出滚动条槽位，横向溢出在这里被切。
    const gutter = (r.width - log.clientWidth) / 2;
    const port = { left: r.left + gutter, right: r.right - gutter, top: r.top, bottom: r.bottom };
    const row = a.querySelector(':scope > .msg-row') as HTMLElement;
    const bubbles = [...row.querySelectorAll(':scope > .msg-text, :scope > .msg-bubbles > .msg-text, :scope > .msg-files')].map(box);
    const texts = row.querySelectorAll(':scope > .msg-text, :scope > .msg-bubbles > .msg-text');
    const last = box(texts[texts.length - 1] ?? row.querySelector(':scope > .msg-files') as Element);
    const parts = [...row.querySelectorAll('.msg-side, .msg-bar-btn, .msg-when')]
      .filter(e => getComputedStyle(e).display !== 'none')
      .map(e => ({ ...box(e), what: (e.getAttribute('aria-label') ?? e.className), // 钮的 ::after 扩了点击范围，scrollWidth 本来就大；只看时间的字有没有被自己的框切掉。
        clipped: e.matches('.msg-when') && (e as HTMLElement).scrollWidth > (e as HTMLElement).clientWidth + 0.5 }));
    const css = getComputedStyle(column);
    return { port, tight: column.hasAttribute('data-tight'), inner: column.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight), bubbles, last, parts };
  });
}

/** 悬停那条，量动作条：在滚动口里、不压气泡、和最后一句字齐平。返回量到的东西给截图前再看一眼。 */
async function expectBarFits(page: Page, article: Locator, label: string) {
  await article.scrollIntoViewIfNeeded();
  const mine = await article.evaluate(a => a.classList.contains('msg-banz'));
  await article.locator(':scope > .msg-row').hover();
  await expect(article.getByRole('button', { name: '回复', exact: true })).toHaveCSS('opacity', '1');
  const g = await geometry(article);
  const where = `${label}（内容区 ${Math.round(g.inner)}px${g.tight ? '，窄' : ''}）`;
  const when = article.locator('time.msg-when');
  if (g.tight) await expect(when, where).toBeHidden();
  else await expect(when, where).toHaveText(/^\d{2}:\d{2}$/);
  expect(g.parts.filter(p => ['回应', '回复', '更多'].includes(p.what)).length, where).toBe(mine ? 2 : 3);
  for (const b of g.bubbles) {
    expect(b.left, `${where} 气泡左缘`).toBeGreaterThanOrEqual(g.port.left - 0.5);
    expect(b.right, `${where} 气泡右缘`).toBeLessThanOrEqual(g.port.right + 0.5);
  }
  const edge = mine ? Math.min(...g.bubbles.map(b => b.left)) : Math.max(...g.bubbles.map(b => b.right));
  for (const p of g.parts) {
    const what = `${where} ${p.what}`;
    expect(p.left, `${what} 左缘`).toBeGreaterThanOrEqual(g.port.left - 0.5);
    expect(p.right, `${what} 右缘`).toBeLessThanOrEqual(g.port.right + 0.5);
    expect(p.clipped, `${what} 自己的字被切`).toBe(false);
    if (mine) expect(p.right, `${what} 压到气泡`).toBeLessThanOrEqual(edge + 0.5);
    else expect(p.left, `${what} 压到气泡`).toBeGreaterThanOrEqual(edge - 0.5);
    if (p.what.includes('msg-side')) continue;
    expect(p.top, `${what} 高过最后一句`).toBeGreaterThanOrEqual(g.last.top - 0.5);
    expect(p.bottom, `${what} 低过最后一句`).toBeLessThanOrEqual(g.last.bottom + 0.5);
  }
  return g;
}

test('右栏拉宽、窗口收窄、宽屏：元和你的消息旁的钮和时间都完整露在对话栏里，不压气泡', async ({ page, yuan }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  yuan.channels.telegram.bindOwner('@banz');
  yuan.channels.telegram.setState({ state: 'connected' });
  await yuan.open(page);
  const box = page.getByRole('combobox', { name: '写给元的消息', exact: true });
  const sendBtn = page.locator('form.composer').getByRole('button', { name: '发送', exact: true });

  const talk = async (text: string, answer: string, files: { name: string; mimeType: string; buffer: Buffer }[] = []) => {
    yuan.llm.plan.push({ text: answer });
    if (files.length) await page.locator('input[type=file]').setInputFiles(files);
    await box.fill(text);
    await sendBtn.click();
    await expect(page.locator('article.msg-yuan[data-acts]').last()).toContainText(answer.split('\n')[0] as string, { timeout: 20000 });
  };
  await talk('短的', SHORT_YUAN);
  await talk(LONG_MINE, LONG_YUAN);
  await talk('分几件说', SPLIT_YUAN);
  await talk(IMAGE_SAID, '图看到了。', [{ name: '蓝.png', mimeType: 'image/png', buffer: solidPng() }]);
  await talk('', '只有图也看到了。', [{ name: '只有图.png', mimeType: 'image/png', buffer: solidPng() }]);
  yuan.llm.plan.push({ text: '渠道这句收到了。' });
  await yuan.channels.telegram.say(CHANNEL_SAID);
  const channel = said(page, CHANNEL_SAID);
  await expect(channel.locator('.channel-mark[data-dir=from]')).toBeVisible({ timeout: 20000 });
  await expect(page.locator('article.msg-yuan[data-acts]').filter({ hasText: '渠道这句收到了。' })).toBeVisible({ timeout: 20000 });

  const long = said(page, '这件事我分三步看');
  const cases: [string, Locator][] = [
    ['长的元', long],
    ['短的元', said(page, SHORT_YUAN)],
    ['横线隔开的元', said(page, '先说第一件')],
    ['长的你', said(page, LONG_MINE)],
    ['带图的你', said(page, IMAGE_SAID)],
    ['只有图的你', page.locator('article.msg-banz[data-acts]').filter({ has: page.locator('.msg-files') }).filter({ hasNot: page.locator('.msg-text') })],
    ['渠道来的你', channel],
  ];
  // 宽代码块在气泡里自己横着滚，不撑宽气泡。
  const pre = long.locator('.md-pre pre');
  const shot = (name: string) => page.screenshot({ path: test.info().outputPath(name) });

  // 宽屏、右栏关着。
  if (await tasksToggle(page).getAttribute('aria-pressed') === 'true') await tasksToggle(page).click();
  await settle(page);
  for (const [label, article] of cases) await expectBarFits(page, article, `宽屏·${label}`);
  await expectBarFits(page, long, '宽屏·长的元');
  await page.waitForTimeout(500);
  await shot('wide-long-yuan.png');

  // 原来的死区：右栏开着拉宽，对话列内容区五六百。左栏开着（窗口变窄先压右栏，不先收左栏）。
  for (const [width, lo, hi, tag] of [[1330, 560, 620, 'dead-600'], [1400, 640, 720, 'dead-680']] as const) {
    await fitColumn(page, width, lo, hi);
    for (const [label, article] of cases) await expectBarFits(page, article, `${tag}·${label}`);
    expect(await pre.evaluate(n => n.scrollWidth > n.clientWidth), `${tag} 代码块该在气泡里滚`).toBe(true);
    await expectBarFits(page, long, `${tag}·长的元`);
    await page.waitForTimeout(500);
    await shot(`${tag}-long-yuan.png`);
    if (tag === 'dead-600') {
      await expectBarFits(page, said(page, IMAGE_SAID), `${tag}·带图的你`);
      await page.waitForTimeout(500);
      await shot(`${tag}-image-mine.png`);
      await expectBarFits(page, channel, `${tag}·渠道来的你`);
      await page.waitForTimeout(500);
      await shot(`${tag}-channel-mine.png`);
    }
  }

  // 窄：内容区不到 540，时间收起，三个钮还在。
  await page.setViewportSize({ width: 880, height: 800 });
  await settle(page);
  for (const [label, article] of cases) {
    const g = await expectBarFits(page, article, `窄·${label}`);
    expect(g.tight, `窄·${label}`).toBe(true);
  }
  await expectBarFits(page, long, '窄·长的元');
  await page.waitForTimeout(500);
  await shot('tight-long-yuan.png');
});
