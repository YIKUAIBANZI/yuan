// 滚动位置：内容来去、栏宽变化、切对话、滚轮随便怎么来，眼前的地方不许被挪走。
// Chromium 自带滚动锚定会盖住毛病（Mac 壳的 WebKit 没有），用例里关掉。
import type { Locator, Page } from '@playwright/test';
import { bridgePath } from '../../core/src/agent-bridge/desk.ts';
import { openMailbox } from '../../core/src/agent-bridge/mailbox.ts';
import { test, expect, seedPlan } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const log = (page: Page) => page.getByRole('log', { name: '对话' });
const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });
const top = (s: Locator) => s.evaluate(el => el.scrollTop);
const fromBottom = (s: Locator) => s.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
/** 等几帧：滚动事件、尺寸回调、滚轮动画都过完（位置连续几帧不动）。 */
const rest = (s: Locator) => s.evaluate(el => new Promise<void>(done => {
  let last = ''; let same = 0;
  const tick = () => { const now = `${el.scrollTop},${el.scrollHeight},${el.clientWidth}`; same = now === last ? same + 1 : 0; last = now; if (same >= 10) done(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));
const prose = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `【${tag}${i + 1}】${'改栏宽的时候这一段会重新折行，正在看的那一行应该留在原处。'.repeat(3)}`).join('\n\n');
const setup = (page: Page) => page.addInitScript(() => {
  const Real = window.EventSource;
  window.EventSource = class extends Real { constructor(url: string | URL, init?: EventSourceInit) { super(url, init); (window as unknown as { es: EventSource }).es = this; } };
  addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '* { overflow-anchor: none !important; }'; document.head.append(s); });
});
async function wheel(page: Page, s: Locator, dy: number) {
  await s.hover({ position: { x: 100, y: 200 } });
  await page.mouse.wheel(0, dy);
  await rest(s);
}

type Step = { key: string; title: string; status: string; [more: string]: unknown };
type Plan = { id: string; steps: Step[] };
const push = (page: Page, plan: Plan) => page.evaluate(p => { (window as unknown as { es: EventSource }).es.dispatchEvent(new MessageEvent('plan.updated', { data: JSON.stringify(p) })); }, plan);
/** 打开一份接力清单的群视图；之后照事件流的样子喂改过的清单。 */
async function openRelay(page: Page, yuan: Yuan, id: string) {
  const plan = await page.evaluate(async planId => ((await (await fetch('/api/tasks')).json()) as { plans: Plan[] }).plans.find(p => p.id === planId), id) as Plan;
  await page.evaluate(planId => {
    localStorage.setItem('yuan.workspace', 'true');
    localStorage.setItem('yuan.route', JSON.stringify({ panel: 'tasks', tab: 'today', stack: [{ kind: 'plan', id: planId }] }));
  }, id);
  await page.reload();
  await expect(page.locator('.plan-page')).toBeVisible();
  const asks = Array.from({ length: 16 }, (_, i) => ({ at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), to: '调研', question: prose(1, `问${i}`), answer: `答${i}` }));
  plan.steps = plan.steps.map((s, i) => i === 0 ? { ...s, bot: { name: '写作' }, status: 'running', started_at: new Date(Date.UTC(2026, 0, 1)).toISOString(), asks } : { ...s, bot: { name: '核价' } });
  await push(page, plan);
  await expect(page.locator('.relay-log')).toContainText('【问151】');
  return { plan, body: page.locator('.thread-body').filter({ has: page.locator('.relay-log') }) };
}

test('接力群里内容变多变少、进行中换成交付：贴底的还贴底，翻上去的不挪', async ({ page, yuan }) => {
  await setup(page);
  await page.setViewportSize({ width: 1280, height: 640 });
  const id = seedPlan(yuan.ledger, '接力', ['running', 'pending']);
  await yuan.open(page);
  const { plan, body } = await openRelay(page, yuan, id);
  const base = structuredClone(plan);
  let held = 0; let followed = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['up', 'down', 'ask', 'hand', 'short', 'running'] as const), n: d.int(1, 6), dy: d.pick([5, 30, 120, 290, 600]) }), 3, 9), async (ops) => {
    Object.assign(plan, structuredClone(base));
    await push(page, plan);
    await wheel(page, body, 9000);
    let pinned = true; let at = await top(body); let n = 0;
    for (const { op, n: size, dy } of ops) {
      const first = plan.steps[0] as Step;
      if (op === 'up') { await wheel(page, body, -dy); pinned = false; at = await top(body); }
      else if (op === 'down') { await wheel(page, body, 9000); pinned = true; }
      else {
        if (op === 'ask') first.asks = [...first.asks as object[], { at: new Date(Date.UTC(2026, 0, 2, 0, ++n)).toISOString(), to: '调研', question: prose(size, `新${n}`) }];
        if (op === 'hand') Object.assign(first, { status: 'passed', ended_at: new Date(Date.UTC(2026, 0, 3)).toISOString(), hand: { summary: prose(size, '交'), outputs: [], decisions: [], open: [], checks: [] } });
        if (op === 'short') first.asks = (first.asks as object[]).slice(0, Math.max(12, (first.asks as object[]).length - size));
        if (op === 'running') { delete first.hand; delete first.ended_at; first.status = 'running'; }
        await push(page, plan);
        await rest(body);
        const max = await body.evaluate(el => el.scrollHeight - el.clientHeight);
        if (pinned) { expect(await fromBottom(body), `${op} 之后没跟到底`).toBeLessThan(2); followed++; }
        else { expect(Math.abs(await top(body) - Math.min(at, max)), `${op} 之后翻上去的位置被挪了`).toBeLessThanOrEqual(1); at = await top(body); held++; }
      }
    }
  }, { runs: 7 });
  expect(held).toBeGreaterThanOrEqual(5);
  expect(followed).toBeGreaterThanOrEqual(5);
});

function mail(yuan: Yuan) {
  const db = openMailbox(bridgePath(yuan.data));
  db.delivery.start({ provider: 'muse', address: 'someone@muse.ai', automatic: true });
  const answer = (text: string) => {
    const row = db.delivery.active('muse');
    if (!row) throw new Error('没有待投递的');
    db.delivery.phase(row.message_id, 'queued', 'sending');
    db.delivery.finish('muse', row.token, text, false);
  };
  answer(db.delivery.active('muse')?.text ?? '');
  let n = 0;
  const add = (paragraphs: number) => { db.bind('muse').propose('main', { text: prose(paragraphs, `信${++n}-`), criteria: '有链接', reason: '能联网', key: `k${n}` }); return n; };
  add(3);
  answer(prose(20, '回'));
  return { db, add };
}
const openBridge = async (page: Page) => {
  await page.locator('[data-conv="bridge:muse"]').click();
  await expect(page.locator('.bridge-log')).toContainText('【回20】');
  return page.locator('.bridge-log');
};

test('外部 AI 对话里随机上下翻、随时来新卡片：翻上去的不被拽回，回到底又跟着走', async ({ page, yuan }) => {
  await setup(page);
  await page.setViewportSize({ width: 1280, height: 640 });
  const { db, add } = mail(yuan);
  try {
    await yuan.open(page);
    const chat = await openBridge(page);
    let held = 0; let followed = 0; let pinned = true; let at = 0;
    await wheel(page, chat, 9000);
    await forAll((d) => d.list(() => ({ op: d.pick(['up', 'up', 'down', 'add', 'poll'] as const), dy: d.pick([4, 20, 59, 200]) }), 5, 8), async (ops) => {
      for (const { op, dy } of ops) {
        if (op === 'up') { await wheel(page, chat, -dy); pinned = false; at = await top(chat); continue; }
        if (op === 'down') { await wheel(page, chat, 90000); pinned = true; continue; }
        const n = op === 'add' ? add(2) : 0;
        const polled = page.waitForResponse(r => r.url().includes('/api/bridge?provider=muse'));
        await page.evaluate(() => { window.dispatchEvent(new Event('yuan:bridge')); });
        await polled;
        if (n) await expect(chat).toContainText(`【信${n}-1】`);
        await rest(chat);
        if (pinned) { expect(await fromBottom(chat)).toBeLessThan(2); followed++; }
        else { expect(Math.abs(await top(chat) - at)).toBeLessThanOrEqual(1); held++; }
      }
    }, { runs: 3 });
    expect(held).toBeGreaterThanOrEqual(3);
    expect(followed).toBeGreaterThanOrEqual(3);
  } finally { db.close(); }
});

const width = (page: Page, px: number) => page.locator('main.board').evaluate((el, w) => { el.style.setProperty('--ws-width', `${w}px`); }, px);
/** 把眼前第一整行对齐到「滚到头时第一行停的地方」（对话里是浮着的顶栏底下），记住它的第一个字。 */
const mark = (s: Locator) => s.evaluate(async el => {
  const was = el.scrollTop;
  el.scrollTop = 0;
  const first = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, n => n.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP).nextNode() as Text;
  const lead = document.createRange(); lead.setStart(first, 0); lead.setEnd(first, 1);
  const rest = lead.getBoundingClientRect().top - el.getBoundingClientRect().top;
  el.scrollTop = was;
  const floor = () => el.classList.contains('chat-log') ? document.querySelector('header.chat-head')?.getBoundingClientRect().bottom ?? 0 : el.getBoundingClientRect().top + rest - 1;
  const find = () => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) for (let i = 0; i < (node.textContent?.length ?? 0); i++) {
      range.setStart(node, i); range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (r.height && r.top >= floor() && r.bottom <= el.getBoundingClientRect().bottom) return range;
    }
    throw new Error('屏上没找到字');
  };
  el.scrollTop += find().getBoundingClientRect().top - floor() - 1;
  await new Promise(done => setTimeout(done, 150));
  const range = find();
  (window as unknown as { mark: Range }).mark = range;
  return range.getBoundingClientRect().top;
});
const markTop = (page: Page) => page.evaluate(() => (window as unknown as { mark: Range }).mark.getBoundingClientRect().top);

/** 逐个走到每一处滚动框。 */
async function regions(page: Page, yuan: Yuan, each: (name: string, s: Locator) => Promise<void>, still: boolean) {
  await setup(page);
  await page.setViewportSize({ width: 1500, height: 640 });
  const plan = seedPlan(yuan.ledger, '接力', ['running', 'pending']);
  const file = seedDoneTask(yuan, '长文', [['long-md', '长文.md', prose(30, '文')]], ['长文.md']);
  const { db } = mail(yuan);
  try {
    await yuan.open(page);
    yuan.llm.plan.push({ text: prose(20, '话') });
    await yuan.send(page, '说长一点');
    await expect(log(page).locator('article[data-message-id]').getByText('【话20】')).toBeVisible();
    await each('对话', log(page));

    await each('接力群', (await openRelay(page, yuan, plan)).body);

    if (still) {
      await page.evaluate(() => { localStorage.removeItem('yuan.route'); });
      await page.reload();
      await openTaskDetail(page, file);
      await page.locator('aside#workspace button.doc-card[data-row-file=long-md]').click();
      const preview = page.locator('section.file-preview .preview-scroll');
      await expect(preview).toContainText('【文30】');
      await each('文件预览', preview);
    } else {
      await page.route(/\/api\/ui\/tasks\/[^/]+\/transcript/, r => r.fulfill({ json: { through: 1, entries: Array.from({ length: 20 }, (_, i) => ({ kind: 'said', id: i + 1, at: new Date().toISOString(), text: prose(1, `工${i}-`) })) } }));
      await page.evaluate(() => { localStorage.removeItem('yuan.route'); });
      await page.reload();
      await yuan.dispatch(page, '长活');
      await page.getByLabel('工人任务：长活', { exact: true }).click();
      const thread = page.locator('#workspace .thread-body');
      await expect(thread).toContainText('【工19-1】');
      await each('任务详情', thread);
    }
    await each('外部 AI', await openBridge(page));
  } finally { db.close(); }
}

test('随机改栏宽，没贴底的滚动框眼前那个字不动，改回原宽滚动位置复原', async ({ page, yuan }) => {
  const seen: string[] = []; let refolded = 0;
  await regions(page, yuan, async (name, s) => {
    await width(page, 420);
    await rest(s);
    await wheel(page, s, -9000);
    await wheel(page, s, await s.evaluate(el => (el.scrollHeight - el.clientHeight) / 2));
    await forAll((d) => d.list(() => d.int(320, 680), 1, 4), async (widths) => {
      await width(page, 420);
      await rest(s);
      const y = await mark(s);
      const at = await top(s);
      const tall = await s.evaluate(el => el.scrollHeight);
      for (const w of widths) {
        await width(page, w);
        await rest(s);
        if (Math.abs(await s.evaluate(el => el.scrollHeight) - tall) > 20) refolded++;
        expect(Math.abs(await markTop(page) - y), `${name} 宽 ${w} 时那个字挪了`).toBeLessThanOrEqual(1);
      }
      await width(page, 420);
      await rest(s);
      expect(Math.abs(await top(s) - at), `${name} 改回原宽没复原`).toBeLessThanOrEqual(1);
    }, { runs: 3 });
    seen.push(name);
  }, true);
  expect(seen).toEqual(['对话', '接力群', '文件预览', '外部 AI']);
  expect(refolded).toBeGreaterThanOrEqual(8);
});

test('随机改栏宽，贴底的滚动框还贴底', async ({ page, yuan }) => {
  const seen: string[] = []; let refolded = 0;
  await regions(page, yuan, async (name, s) => {
    await width(page, 420);
    await rest(s);
    await wheel(page, s, 90000);
    await forAll((d) => d.list(() => d.int(320, 680), 1, 4), async (widths) => {
      for (const w of widths) {
        const tall = await s.evaluate(el => el.scrollHeight);
        await width(page, w);
        await rest(s);
        if (Math.abs(await s.evaluate(el => el.scrollHeight) - tall) > 20) refolded++;
        expect(await fromBottom(s), `${name} 宽 ${w} 时不贴底了`).toBeLessThan(2);
      }
    }, { runs: 3 });
    seen.push(name);
  }, false);
  expect(seen).toEqual(['对话', '接力群', '任务详情', '外部 AI']);
  expect(refolded).toBeGreaterThanOrEqual(8);
});

test('长短不一的对话来回切、切之前随便翻到哪：切过去停在最底，并叫画面跟过来', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await yuan.open(page);
  const ids = ['main'];
  for (const [i, length] of [1, 14, 30].entries()) {
    const view = await page.evaluate(async task => (await fetch('/api/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'side', parent: 'main', task }) })).json() as Promise<{ id: string }>, `旁${i}`);
    ids.push(view.id);
    await page.locator(`nav.side [data-conv="${view.id}"]`).first().click();
    yuan.llm.plan.push({ text: prose(length, `边${i}-`) });
    await box(page).fill('说');
    await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(log(page).locator('article[data-message-id]').getByText(`【边${i}-${length}】`)).toBeVisible();
  }
  // Chromium 没有「画面停在旧位置」的毛病，只能看有没有挪那一下：记下往对话框 scrollTop 里写过的值。
  await page.evaluate(() => {
    const real = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') as PropertyDescriptor;
    const w = window as unknown as { wrote: number[] }; w.wrote = [];
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get() { return real.get?.call(this) as number; }, set(v: number) { if ((this as Element).classList.contains('chat-log')) w.wrote.push(v); real.set?.call(this, v); } });
  });
  let now = ids.at(-1) as string; let switched = 0;
  await forAll((d) => d.list(() => ({ to: d.pick(ids), up: d.pick([0, 40, 400, 5000]) }), 2, 6), async (ops) => {
    for (const { to, up } of ops) {
      if (to === now) continue;
      if (up) await wheel(page, log(page), -up);
      await page.evaluate(() => { (window as unknown as { wrote: number[] }).wrote = []; });
      await (to === 'main' ? page.locator('nav.side button.side-yuan') : page.locator(`nav.side [data-conv="${to}"]`).first()).click();
      now = to; switched++;
      await expect.poll(() => page.evaluate(() => { const w = (window as unknown as { wrote: number[] }).wrote; return w.some((v, i) => i > 0 && Math.abs(Math.abs(v - (w[i - 1] as number)) - 1) < 0.01); }), { message: '没有挪那一下', timeout: 3000 }).toBe(true);
      await rest(log(page));
      expect(await fromBottom(log(page))).toBeLessThan(2);
      expect(await log(page).evaluate(el => { const b = el.getBoundingClientRect(); return [...el.querySelectorAll('article')].some(a => { const r = a.getBoundingClientRect(); return r.bottom > b.top && r.top < b.bottom; }); })).toBe(true);
    }
  }, { runs: 6 });
  expect(switched).toBeGreaterThanOrEqual(8);
});

test('滚轮在哪儿怎么滚，整页都不动，根元素不回弹', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: prose(12, '滚') });
  await yuan.send(page, '说长一点');
  await expect(log(page).locator('article[data-message-id]').getByText('【滚12】')).toBeVisible();
  let turns = 0;
  await forAll((d) => ({ w: d.pick([500, 900, 1280]), h: d.pick([420, 800]), wheels: d.list(() => ({ x: d.int(0, 99), y: d.int(0, 99), dx: d.pick([-800, 0, 800]), dy: d.pick([-3000, -60, 60, 3000]) }), 3, 8) }), async ({ w, h, wheels }) => {
    await page.setViewportSize({ width: w, height: h });
    for (const { x, y, dx, dy } of wheels) {
      await page.mouse.move(x / 100 * w, y / 100 * h);
      await page.mouse.wheel(dx, dy);
      turns++;
      expect(await page.evaluate(() => [scrollX, scrollY, getComputedStyle(document.documentElement).overscrollBehaviorY])).toEqual([0, 0, 'none']);
    }
  }, { runs: 10 });
  expect(turns).toBeGreaterThanOrEqual(30);
});
