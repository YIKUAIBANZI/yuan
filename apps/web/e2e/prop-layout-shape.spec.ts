// 版面：随机的内容、窗口和栏宽下，该看见的看得全、不互相压。
import type { Page } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { test, expect } from './fixture.ts';
import { auditPage, describeAudit } from './audit.ts';
import { seedDoneTask } from './shared.ts';
import { forAll } from '../../core/test/prop/kit.ts';

/** 首屏是合成一次要的：让它要不成，各份就单独要，下面的改写才接得住。 */
const apart = (page: Page) => page.route(/\/api\/bootstrap/, route => route.fulfill({ status: 404, body: '' }));
const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });
const rest = (page: Page) => page.evaluate(() => new Promise<void>(done => {
  let last = ''; let same = 0;
  const tick = () => { const now = [...document.querySelectorAll('.chat-column, aside.workspace')].map(e => { const b = e.getBoundingClientRect(); return `${b.left},${b.width},${b.height}`; }).join(); same = now === last ? same + 1 : 0; last = now; if (same >= 8) done(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));
/** 右栏开合记在本地；宽度直接改看板上的变量，和拖把手走的是同一个。 */
async function shape(page: Page, width: number, ws: number | null) {
  await page.setViewportSize({ width, height: 800 });
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== String(ws !== null)) await toggle.click();
  if (ws !== null) await page.locator('main.board').evaluate((el, w) => { el.style.setProperty('--ws-width', `min(${w}px, calc(100vw - 660px))`); }, ws);
  await rest(page);
}

test('头像晕的时候，八种壳子、每种尺寸下螺旋相邻两圈之间都有缝', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  await page.getByRole('button', { name: '换头像' }).click();
  const big = page.locator('.look-stage svg.look');
  const shapes = page.getByRole('radiogroup', { name: '形状' }).getByRole('radio');
  await expect(shapes).toHaveCount(8);
  const count = await shapes.count();
  let measured = 0;
  for (let i = 0; i < count; i++) {
    await shapes.nth(i).click();
    await expect(shapes.nth(i)).toHaveAttribute('aria-checked', 'true');
    for (let n = 0; n < 3; n++) await big.dispatchEvent('pointerdown');
    await expect(big).toHaveAttribute('data-face', 'dizzy');
    const gaps = await big.evaluate(svg => {
      const out: { size: string; px: number }[] = [];
      const was = { size: svg.getAttribute('data-size'), width: svg.style.width, height: svg.style.height };
      const tokens = getComputedStyle(document.documentElement);
      // 各处用到的头像尺寸：左栏行、对话头、资料页、换头像的大图。
      for (const [size, token] of [['row', '--av-m'], ['row', '--av-row'], ['id', '--av-id'], ['l', '--av-l'], ['xl', '--av-xl']] as const) {
        const side = parseFloat(tokens.getPropertyValue(token));
        svg.setAttribute('data-size', size); svg.style.width = svg.style.height = `${side}px`;
        for (const path of svg.querySelectorAll<SVGPathElement>('[data-p="swirl"]')) {
          const at = Array.from({ length: Math.floor(path.getTotalLength() * 4) }, (_, k) => path.getPointAtLength(k / 4));
          let near = Infinity;
          at.forEach((a, k) => at.slice(k + 32).forEach(b => { near = Math.min(near, Math.hypot(a.x - b.x, a.y - b.y)); }));
          const m = path.getScreenCTM() as DOMMatrix;
          out.push({ size: token, px: (near - parseFloat(getComputedStyle(path).strokeWidth)) * Math.hypot(m.a, m.b) });
        }
      }
      svg.setAttribute('data-size', was.size as string); svg.style.width = was.width; svg.style.height = was.height;
      return out;
    });
    for (const gap of gaps) expect(gap.px, `第 ${i + 1} 种壳 ${gap.size}`).toBeGreaterThan(0.1);
    measured += gaps.length;
    await page.waitForTimeout(1000);
  }
  expect(count).toBe(8);
  expect(measured).toBe(8 * 5 * 2);
});

const WORDS = ['好', '这是一段比较长的话，', 'abcdefghij'.repeat(6), '\n\n', '`code_without_spaces_at_all_in_it_long`', ' ', '- 一条\n', '```\nconst veryLongLine = computeTheWidthOfEverything(alpha, beta, gamma, delta, epsilon, zeta, eta);\n```\n'];

test('随机长短的消息、随机窗口和右栏宽度下，气泡旁的钮和时间都在对话栏里、不压气泡', async ({ page, yuan }) => {
  await yuan.open(page);
  let round = 0;
  await forAll((d) => d.list(() => ({ mine: d.bool(), text: `话${d.text(WORDS, 14)}` }), 4, 8), async (said) => {
    for (const { mine, text } of said) {
      const asked = yuan.writer.user(mine ? text : '问');
      yuan.ledger.recordUser(asked);
      yuan.ledger.db.prepare('UPDATE inbound SET processed=1').run();
      if (!mine) yuan.writer.assistant(text, `turn-prop-${++round}`, [asked.event_id]);
    }
  }, { runs: 3 });
  await page.reload();
  await expect(box(page)).toBeVisible();
  let checked = 0;
  await forAll((d) => ({ width: d.int(761, 1700), ws: d.pick([null, 300, 420, 560, 800, 1200]) }), async ({ width, ws }) => {
    await shape(page, width, ws);
    const bad = await page.evaluate(() => {
      const logEl = document.querySelector('.chat-log') as HTMLElement;
      const port = logEl.getBoundingClientRect();
      const out: string[] = []; let n = 0;
      for (const article of logEl.querySelectorAll('article[data-acts]')) {
        const bubbles = [...article.querySelectorAll(':scope > .msg-row > .msg-text, :scope > .msg-row > .msg-bubbles > .msg-text')].map(e => e.getBoundingClientRect());
        for (const part of article.querySelectorAll<HTMLElement>('.msg-side, .msg-bar-btn, .msg-when')) {
          if (getComputedStyle(part).display === 'none') continue;
          const r = part.getBoundingClientRect(); n++;
          const what = `${article.textContent?.slice(0, 12)} ${part.getAttribute('aria-label') ?? part.className}`;
          if (r.left < port.left - 0.5 || r.right > port.left + logEl.clientWidth + (port.width - logEl.clientWidth) / 2 + 0.5) out.push(`${what} 出了对话栏`);
          if (bubbles.some(b => r.left < b.right - 0.5 && r.right > b.left + 0.5 && r.top < b.bottom - 0.5 && r.bottom > b.top + 0.5)) out.push(`${what} 压到气泡`);
          if (part.matches('.msg-when') && part.scrollWidth > part.clientWidth + 0.5) out.push(`${what} 时间被切`);
        }
      }
      return { out: out.slice(0, 5), n };
    });
    expect(bad.out).toEqual([]);
    checked += bad.n;
  }, { runs: 18 });
  expect(checked).toBeGreaterThan(300);
});

const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const png = (w: number, h: number) => {
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((1 + w * 3) * h, 90))), chunk('IEND', Buffer.alloc(0))]);
};

test('随机张数和宽高的图片消息：框贴着图、不裁、不出气泡列', async ({ page, yuan }) => {
  await apart(page);
  // 一半的图不带宽高（旧附件、量不出来的格式就是这样），两条排法都走到。
  let stripped = 0;
  await page.route(/\/api\/messages(\?|$)/, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch(); const body = await response.json() as { messages: { attachments?: { name?: string; width?: number; height?: number }[] }[] };
    for (const a of body.messages.flatMap(m => m.attachments ?? [])) if (/-(0|2|4)\.png$/.test(a.name ?? '')) { delete a.width; delete a.height; stripped++; }
    return route.fulfill({ response, json: body });
  });
  await yuan.open(page);
  const sent: number[] = [];
  await forAll((d) => d.list(() => ({ w: d.pick([20, 96, 240, 700, 1600]) + d.int(0, 40), h: d.pick([20, 96, 240, 700, 1400]) + d.int(0, 40) }), 1, 5), async (images) => {
    yuan.llm.plan.push({ text: `看到了${sent.length}` });
    await page.locator('input[type=file]').setInputFiles(images.map(({ w, h }, i) => ({ name: `${sent.length}-${i}.png`, mimeType: 'image/png', buffer: png(w, h) })));
    await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('article.msg-yuan', { hasText: `看到了${sent.length}` })).toBeVisible();
    sent.push(images.length);
  }, { runs: 6 });
  const total = sent.reduce((a, b) => a + b, 0);
  await page.reload();
  await expect.poll(() => page.locator('.msg-banz .msg-thumb').count()).toBe(total);
  expect(stripped).toBeGreaterThanOrEqual(5);
  expect(await page.locator('.msg-banz .msg-thumb img[data-sized]').count()).toBeGreaterThanOrEqual(1);
  // 屏外的图是懒加载的。
  await page.locator('.msg-banz .msg-thumb img').evaluateAll(all => { for (const img of all) (img as HTMLImageElement).loading = 'eager'; });
  await expect.poll(() => page.locator('.msg-banz .msg-thumb img').evaluateAll(all => all.filter(i => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0).length)).toBe(total);
  await forAll((d) => d.int(390, 1500), async (width) => {
    await page.setViewportSize({ width, height: 800 });
    await rest(page);
    const bad = await page.locator('.msg-banz .msg-thumb').evaluateAll(all => all.flatMap((thumb, i) => {
      const img = thumb.querySelector('img') as HTMLImageElement;
      const [outer, inner, column] = [thumb, img, thumb.closest('article') as Element].map(e => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
      const natural = img.naturalWidth / img.naturalHeight;
      const out: string[] = [];
      if (Math.abs(outer.width - inner.width) > 1 || Math.abs(outer.height - inner.height) > 1) out.push(`第 ${i} 张框 ${outer.width}x${outer.height} 图 ${inner.width}x${inner.height}`);
      // contain 的框可以比图扁，只上下留边；别的填法比例必须照原图。
      if (getComputedStyle(img).objectFit !== 'contain' && Math.abs(img.clientWidth - img.clientHeight * natural) > 1.5 + natural * 0.6) out.push(`第 ${i} 张比例 ${img.clientWidth}x${img.clientHeight} 原 ${img.naturalWidth}x${img.naturalHeight}`);
      if (outer.left < column.left - 1 || outer.right > column.right + 1 || column.right > innerWidth + 1) out.push(`第 ${i} 张出了列`);
      return out;
    }));
    expect(bad.slice(0, 5)).toEqual([]);
  }, { runs: 14 });
  expect(total).toBeGreaterThanOrEqual(10);
  expect(sent.some(n => n > 1)).toBe(true);
});

test('任务签的名字多长、栏多窄，签里的东西都在框内，状态词完整一行', async ({ page, yuan }) => {
  const ids = ['甲', '乙', '丙'].map(n => seedDoneTask(yuan, n, [[`f-${n}`, `${n}.md`, n]]));
  let titles: string[] = [];
  await apart(page);
  await page.route(/\/api\/messages(\?|$)/, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch(); const body = await response.json() as { messages: { type: string; report_tickets?: unknown }[] };
    const last = body.messages.findLast(m => m.type === 'assistant_message');
    if (last) last.report_tickets = titles.map((title, i) => ({ id: ids[i], title, state: 'awaiting' }));
    return route.fulfill({ response, json: body });
  });
  await yuan.open(page);
  let cut = 0; let tags = 0;
  await forAll((d) => ({ titles: d.list(() => `题${d.text(['部署官网', 'and_a_very_long_name_', ' ', '并绑定域名', 'x'], 14)}`, 1, 3), width: d.int(761, 1500), ws: d.pick([null, 320, 440, 640]) }), async (c) => {
    titles = c.titles;
    await page.evaluate(() => { localStorage.clear(); });
    await page.reload();
    await expect(box(page)).toBeVisible();
    await shape(page, c.width, c.ws);
    await expect(page.locator('.chat-column button.msg-ticket', { hasText: titles.at(-1) as string }).first()).toBeVisible();
    const seen = await page.locator('.chat-column button.msg-ticket').evaluateAll(all => all.map(tag => {
      const b = tag.getBoundingClientRect(); const out: string[] = [];
      for (const child of tag.children) {
        const range = document.createRange(); range.selectNodeContents(child);
        const r = child.getBoundingClientRect();
        if (r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5) out.push(`${child.textContent} 出框`);
        if (new Set([...range.getClientRects()].map(x => Math.round(x.top))).size > 1 && !child.classList.contains('msg-ticket-title')) out.push(`${child.textContent} 折行`);
      }
      const column = (tag.closest('.chat-column') as Element).getBoundingClientRect();
      if (b.left < column.left - 0.5 || b.right > column.right + 0.5) out.push('签出了对话列');
      const title = tag.querySelector('.msg-ticket-title') as HTMLElement;
      return { out, cut: title.scrollWidth > title.clientWidth, word: (tag.lastElementChild?.textContent ?? '').length };
    }));
    for (const s of seen) { expect(s.out).toEqual([]); expect(s.word).toBeGreaterThan(1); tags++; if (s.cut) cut++; }
  }, { runs: 10 });
  expect(tags).toBeGreaterThanOrEqual(10);
  expect(cut).toBeGreaterThanOrEqual(3);
});

test('权限卡里随便多长、有没有空格、几行，全文都能在框内滚到看见', async ({ page, yuan }) => {
  let detail = '';
  await apart(page);
  await page.route('**/api/brain', async route => {
    const real = await (await route.fetch()).json() as object;
    await route.fulfill({ json: { ...real, permits: [{ id: 'prop', short_code: 'AB12', brain: '元', channel: 'web', verb: '执行命令', detail, always: '始终允许', created_at: new Date().toISOString() }] } });
  });
  await yuan.open(page);
  let scrolled = 0; let cases = 0;
  await forAll((d) => ({ text: `头${d.text(['rm -rf /tmp/build ', 'a'.repeat(90), '\n', '把文件搬走，', ' && echo done', '\n\n'], 30)}尾`, width: d.int(420, 1400), height: d.pick([520, 800]) }), async (c) => {
    detail = c.text;
    await page.setViewportSize({ width: c.width, height: c.height });
    // 右栏开着时在窄屏上盖住整页。
    await page.evaluate(() => { localStorage.setItem('yuan.workspace', 'false'); });
    await page.reload();
    const code = page.locator('.permit-detail');
    await expect(code).toHaveText(detail, { useInnerText: false });
    await page.waitForTimeout(250);
    const seen = await code.evaluate(el => {
      const text = el.firstChild as Text;
      const visible = (at: number) => {
        const range = document.createRange(); range.setStart(text, at); range.setEnd(text, at + 1);
        const own = el.getBoundingClientRect(); let r = range.getBoundingClientRect();
        el.scrollTop += r.top - own.top; el.scrollLeft += r.left - own.left; r = range.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === el && r.top >= own.top - 1 && r.bottom <= own.bottom + 1 && r.left >= own.left - 1 && r.right <= own.right + 1;
      };
      const style = getComputedStyle(el);
      const overflows = el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
      // 每隔几个字抽一个，头尾必查。
      const hidden: number[] = [];
      for (let at = 0; at < text.length; at += 37) if (text.data[at] !== '\n' && !visible(at)) hidden.push(at);
      if (!visible(text.length - 1)) hidden.push(text.length - 1);
      return { hidden: hidden.slice(0, 5), overflows, reachable: !overflows || /auto|scroll/.test(style.overflowY) };
    });
    expect(seen.hidden).toEqual([]);
    expect(seen.reachable, '超出框却滚不了').toBe(true);
    cases++; if (seen.overflows) scrolled++;
  }, { runs: 10 });
  expect(cases).toBeGreaterThanOrEqual(10);
  expect(scrolled).toBeGreaterThanOrEqual(3);
});

test('窗口多窄、名字和状态多长，对话头都是一行，两侧的钮不缩不溢', async ({ page, yuan }) => {
  await yuan.open(page);
  let long = 0;
  await forAll((d) => ({ width: d.int(360, 1500), name: `名${d.text(['很长的旁聊标题', 'project-folder-name', ' ', '元'], 12)}`, status: d.pick(['待命中', '正在撰写', '等待工人交付', '在问调研这一步做完没有做完还要多久']) }), async ({ width, name, status }) => {
    await page.setViewportSize({ width, height: 700 });
    await rest(page);
    const seen = await page.evaluate(([n, s]) => {
      const head = document.querySelector('header.chat-head') as HTMLElement;
      (head.querySelector('.who-name') as HTMLElement).textContent = n as string;
      (head.querySelector('.who-status > span') as HTMLElement).textContent = s as string;
      const h = head.getBoundingClientRect();
      const tag = (head.querySelector('.who-tag') as HTMLElement).getBoundingClientRect();
      const lines = ['.who-name', '.who-status > span'].map(q => { const el = head.querySelector(q) as HTMLElement; const range = document.createRange(); range.selectNodeContents(el); return new Set([...range.getClientRects()].map(r => Math.round(r.top))).size; });
      const side = parseFloat(getComputedStyle(head).getPropertyValue('--h-bar'));
      const buttons = [...head.querySelectorAll('.head-toggle')].map(b => b.getBoundingClientRect());
      return { lines, shrunk: buttons.filter(b => b.width < side - 0.5 || b.height < side - 0.5).length, out: buttons.filter(b => b.left < h.left - 0.5 || b.right > h.right + 0.5).length,
        covered: buttons.filter(b => b.left < tag.right - 0.5 && b.right > tag.left + 0.5 && b.top < tag.bottom - 0.5 && b.bottom > tag.top + 0.5).length,
        buttons: buttons.length, cut: (head.querySelector('.who-name') as HTMLElement).scrollWidth > (head.querySelector('.who-name') as HTMLElement).clientWidth };
    }, [name, status]);
    expect([seen.lines, seen.shrunk, seen.out, seen.covered]).toEqual([[1, 1], 0, 0, 0]);
    expect(seen.buttons).toBeGreaterThanOrEqual(1);
    if (seen.cut) long++;
  }, { runs: 25 });
  expect(long).toBeGreaterThanOrEqual(5);
});

test('鼠标随便划过对话，停不满 0.1 秒的那条不冒操作钮；键盘走到立刻出', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(page.locator('article[data-acts]').last()).toBeVisible();
  await rest(page);
  await page.mouse.move(2, 2);
  await page.evaluate(() => {
    const w = window as unknown as { rows: Map<Element, { since: number; longest: number; seen: number }> };
    w.rows = new Map();
    for (const row of document.querySelectorAll('article[data-acts]')) {
      const at = { since: 0, longest: 0, seen: 0 }; w.rows.set(row, at);
      row.addEventListener('mouseenter', () => { at.since = performance.now(); });
      row.addEventListener('mouseleave', () => { at.longest = Math.max(at.longest, performance.now() - at.since); });
    }
    const tick = () => { for (const [row, at] of w.rows) at.seen = Math.max(at.seen, ...[...row.querySelectorAll('.msg-bar-btn')].map(b => Number(getComputedStyle(b).opacity))); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  const boxes = await page.locator('article[data-acts] > .msg-row').evaluateAll(all => all.map(e => e.getBoundingClientRect()).filter(r => r.top > 120 && r.bottom < innerHeight - 140).map(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })));
  expect(boxes.length).toBeGreaterThanOrEqual(3);
  let brief = 0;
  await forAll((d) => d.list(() => ({ row: d.int(0, boxes.length - 1), stay: d.pick([0, 0, 15, 30]) }), 3, 10), async (path) => {
    await page.mouse.move(2, 2);
    await page.waitForTimeout(200);
    await page.evaluate(() => { for (const at of (window as unknown as { rows: Map<Element, { longest: number; seen: number }> }).rows.values()) { at.longest = 0; at.seen = 0; } });
    for (const { row, stay } of path) { const b = boxes[row] as { x: number; y: number }; await page.mouse.move(b.x, b.y); await page.waitForTimeout(stay); }
    await page.mouse.move(2, 2);
    await page.waitForTimeout(150);
    const rows = await page.evaluate(() => [...(window as unknown as { rows: Map<Element, { longest: number; seen: number }> }).rows.values()]);
    for (const at of rows) if (at.longest > 0 && at.longest < 80) { expect(at.seen, `停了 ${at.longest}ms`).toBeLessThan(0.05); brief++; }
  }, { runs: 10 });
  expect(brief).toBeGreaterThanOrEqual(15);
  // 键盘走到：不等那 0.1 秒。
  const delays = await page.locator('article[data-acts] .msg-bar-btn').last().evaluate(button => {
    (button as HTMLElement).focus();
    return getComputedStyle(button).transitionDelay.split(', ').map(parseFloat);
  });
  expect(Math.max(...delays)).toBe(0);
  await expect(page.locator('article[data-acts] .msg-bar-btn').last()).toHaveCSS('opacity', '1', { timeout: 2000 });
});

for (const scheme of ['light', 'dark'] as const) {
  test(`${scheme === 'light' ? '浅' : '深'}色下设置每一页的字，对比度都够 4.5`, async ({ page, yuan }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await yuan.open(page);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const dialog = page.locator('#settings');
    await expect(dialog.locator('.settings-tab').first()).toBeVisible();
    const tabs = await dialog.locator('.settings-tab').allInnerTexts();
    const bad: string[] = []; let texts = 0;
    for (const tab of tabs) {
      await dialog.locator('.settings-tab', { hasText: new RegExp(`^${tab.trim()}$`) }).click();
      await page.waitForTimeout(600);
      const seen = await auditPage(page);
      texts += seen.textCount;
      bad.push(...describeAudit({ ...seen, small: [], noPress: [] }).map(line => `${tab}：${line}`));
    }
    expect(tabs.length).toBeGreaterThanOrEqual(7);
    expect(texts).toBeGreaterThan(100);
    expect(bad).toEqual([]);
  });
}
