// 开合、浮层和指针：随机的时机和顺序下，停稳后的版面、阅读位置和底下的看板都得对。
import type { Page } from '@playwright/test';
import { test, expect, type Yuan } from './fixture.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const board = (page: Page) => page.locator('main.board');
const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const mod = (key: string) => `ControlOrMeta+${key}`;
const still = (page: Page) => page.evaluate(() => new Promise<void>(done => {
  let last = ''; let same = 0;
  const tick = () => {
    const column = document.querySelector('.chat-column') as HTMLElement;
    const now = [column, document.querySelector('.side') as HTMLElement].map(e => { const b = e.getBoundingClientRect(); return `${b.left},${b.width}`; }).join();
    same = now === last && !column.hasAttribute('data-moving') && !document.querySelector('.board[data-glide]') ? same + 1 : 0; last = now;
    if (same >= 6) done(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));
async function rightPane(page: Page, open: boolean) {
  if (await tasksToggle(page).getAttribute('aria-pressed') !== String(open)) await tasksToggle(page).click();
  await still(page);
}
/** 在页面里按给定的间隔点开合钮，好在过渡半路上反向。记下这期间有没有挂 data-moving、对话列排版位置出现过几个值。 */
// 左栏收着时它自己那颗「收起」还在屏外，得按开合状态挑钮。
const SIDE = 'main.board[data-side="open"] button[aria-label="收起侧边栏"], main.board:not([data-side="open"]) button[aria-label="展开侧边栏"]';
const RIGHT = '.chat-head button.head-toggle[aria-label="任务"]';
const toggles = (page: Page, button: string, gaps: readonly number[]) => page.evaluate(async ([selector, list]) => {
  const column = document.querySelector('.chat-column') as HTMLElement;
  const lefts = new Set<number>(); let moving = 0; let skipped = 0; let going = true;
  const tick = () => {
    lefts.add(column.offsetLeft);
    if (column.hasAttribute('data-moving')) { moving++; if (getComputedStyle(column.firstElementChild as Element).contentVisibility === 'auto') skipped++; }
    if (going) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  for (const gap of list) {
    (document.querySelector(selector) as HTMLElement).click();
    await new Promise(r => setTimeout(r, gap));
  }
  await new Promise(r => setTimeout(r, 600));
  going = false;
  return { lefts: lefts.size, moving, skipped };
}, [button, gaps] as const);
function talk(yuan: Yuan, turns: number) {
  for (let i = 0; i < turns; i++) {
    const asked = yuan.writer.user(`问第 ${i} 句`);
    yuan.ledger.recordUser(asked);
    yuan.writer.assistant(`回第 ${i} 句：${'这是一段比较长的回复。'.repeat(1 + (i % 7) * 2)}`, `turn-motion-${i}`, [asked.event_id]);
  }
  yuan.ledger.db.prepare('UPDATE inbound SET processed=1').run();
}

test('列宽不变时开合左栏，对话列一步排到位，中途怎么反向，停稳都和直接排出来一样', async ({ page, yuan }) => {
  talk(yuan, 4);
  await page.setViewportSize({ width: 1500, height: 800 });
  await yuan.open(page);
  await rightPane(page, false);
  const shape = () => page.evaluate(() => ({
    glide: document.querySelector('.board')?.hasAttribute('data-glide'),
    parts: ['.chat-column', '.composer-dock', '.chat-head-lead', '.chat-head > .who', '.chat-head-tools'].map(q => { const e = document.querySelector(q) as HTMLElement; const b = e.getBoundingClientRect(); return [q, Math.round(b.left), Math.round(b.width), getComputedStyle(e).transform]; }),
  }));
  let reversed = 0;
  await forAll((d) => ({ width: d.int(1400, 1800), gaps: d.list(() => d.pick([0, 30, 90, 180, 500]), 1, 4) }), async ({ width, gaps }) => {
    await page.setViewportSize({ width, height: 800 });
    await still(page);
    // 每个例子都从左栏开着起步，收缩时重放才对得上。
    if (await board(page).getAttribute('data-side') !== 'open') { await page.locator(SIDE).evaluate(el => (el as HTMLElement).click()); await still(page); }
    await expect(board(page)).toHaveAttribute('data-side', 'open');
    const seen = await toggles(page, SIDE, gaps);
    expect(seen.moving, '列宽没变却走了逐帧重排的路').toBe(0);
    expect(seen.lefts).toBeLessThanOrEqual(2);
    await still(page);
    await expect(board(page)).toHaveAttribute('data-side', gaps.length % 2 ? 'collapsed' : 'open');
    const landed = await shape();
    await page.reload();
    await expect(box(page)).toBeVisible();
    await still(page);
    expect(landed).toEqual(await shape());
    if (gaps.slice(0, -1).some(g => g < 320)) reversed++;
  }, { runs: 8 });
  expect(reversed).toBeGreaterThanOrEqual(3);
});

test('对话多长、翻到哪、开合几次，列宽在变时屏外的不重排，停稳后摘掉标记、阅读位置不动', async ({ page, yuan }) => {
  talk(yuan, 20);
  await page.setViewportSize({ width: 1100, height: 700 });
  await yuan.open(page);
  await rightPane(page, false);
  const log = page.locator('.chat-log');
  let pinned = 0; let history = 0;
  await forAll((d) => ({ width: d.int(1000, 1200), at: d.pick([1, 1, d.int(10, 90) / 100]), gaps: d.list(() => d.pick([60, 150, 500]), 1, 3) }), async ({ width, at, gaps }) => {
    await page.setViewportSize({ width, height: 700 });
    await still(page);
    // 像人一样滚：等滚动事件送到，贴不贴底才算数。
    await log.evaluate(async (el, where) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * where; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); }, at);
    const first = () => log.evaluate((el, mark) => {
      const edge = el.getBoundingClientRect().top;
      const rows = [...(el.firstElementChild as HTMLElement).children] as HTMLElement[];
      if (mark) { for (const r of rows) delete r.dataset.probe; (rows.find(r => r.getBoundingClientRect().bottom > edge) as HTMLElement).dataset.probe = ''; }
      return { top: (el.querySelector('[data-probe]') as HTMLElement).getBoundingClientRect().top, gap: el.scrollHeight - el.scrollTop - el.clientHeight };
    }, mark);
    let mark = true;
    const before = await first(); mark = false;
    // 偶数次：回到原来的列宽，没贴底时第一条该停在原处。
    const seen = await toggles(page, RIGHT, [...gaps, ...gaps]);
    await still(page);
    const after = await first();
    expect(seen.moving).toBeGreaterThan(0);
    expect(seen.skipped).toBeGreaterThan(0);
    await expect(page.locator('.chat-column[data-moving]')).toHaveCount(0);
    if (at === 1) { expect(after.gap).toBeLessThanOrEqual(1); pinned++; }
    else { expect(Math.abs(after.top - before.top), `${before.top} -> ${after.top}`).toBeLessThanOrEqual(1); history++; }
  }, { runs: 10 });
  expect(pinned).toBeGreaterThanOrEqual(3);
  expect(history).toBeGreaterThanOrEqual(2);
});

test('滑出的左栏，指针多快离开、滑到一半就走、出窗或窗口失焦，最后都收回', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
  await still(page);
  const expand = page.getByRole('button', { name: '展开侧边栏', exact: true });
  let slid = 0; let early = 0;
  await forAll((d) => ({
    wait: d.pick([0, 20, 80, 200, 500]), end: d.pick(['move', 'move', 'leave', 'blur']),
    path: d.list(() => ({ x: d.int(1, 1270), y: d.int(1, 790), steps: d.pick([1, 3, 12]) }), 0, 3), out: { x: d.int(500, 1270), y: d.int(1, 790), steps: d.pick([1, 8]) },
  }), async ({ wait, end, path, out }) => {
    await page.mouse.move(700, 400);
    await still(page);
    const at = await expand.boundingBox();
    if (!at) throw new Error('没有侧栏钮');
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await expect(board(page)).toHaveAttribute('data-side', 'peek');
    slid++;
    await page.waitForTimeout(wait);
    if (wait < 320) early++;
    for (const p of path) await page.mouse.move(p.x, p.y, { steps: p.steps });
    if (end === 'move') await page.mouse.move(out.x, out.y, { steps: out.steps });
    else await page.evaluate(how => { if (how === 'blur') window.dispatchEvent(new Event('blur')); else document.documentElement.dispatchEvent(new MouseEvent('mouseleave')); }, end);
    await expect(board(page)).toHaveAttribute('data-side', 'collapsed', { timeout: 2000 });
  }, { runs: 14 });
  expect(slid).toBeGreaterThanOrEqual(14);
  expect(early).toBeGreaterThanOrEqual(5);
});

test('大卡或菜单开着时随便按什么，底下的看板不动、字不进输入框，一下 Esc 只收一层', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await page.locator('.chat-column button.taskline-main').click();
  await expect(page.locator('.task-page')).toBeVisible();
  const under = () => page.evaluate(() => JSON.stringify({
    side: document.querySelector('.board')?.getAttribute('data-side'), ws: document.querySelector('.board')?.getAttribute('data-workspace'),
    who: document.querySelector('.who-main')?.getAttribute('aria-label'), route: localStorage.getItem('yuan.route'), convs: document.querySelectorAll('nav.side .side-item').length,
    typed: (document.querySelector('[role=combobox][aria-label^="写给"]') as HTMLTextAreaElement).value,
  }));
  const depth = () => page.evaluate(() => document.querySelectorAll('dialog[open]:not([data-closing]), :popover-open').length);
  const layers = {
    settings: async () => { await page.keyboard.press(mod(',')); await expect(page.locator('#settings')).toBeVisible(); },
    newConv: async () => { await page.keyboard.press(mod('Shift+n')); await expect(page.locator('dialog:modal')).toBeVisible(); },
    menu: async () => {
      const row = page.locator('article[data-acts]').last();
      await row.hover(); await row.locator('.msg-bar-btn[aria-label="更多"]').click();
      await expect(page.locator(':popover-open')).toHaveCount(1);
    },
  };
  const keys = [mod('n'), mod('Shift+n'), mod('k'), mod('\\'), mod('1'), mod('2'), 'Control+Meta+s', 'a', 'z', 'cmd:search', 'cmd:side', 'cmd:sidebar', 'cmd:workspace', 'cmd:new-conversation'];
  let modal = 0; let menus = 0;
  await forAll((d) => ({ layer: d.pick(['settings', 'newConv', 'menu'] as const), keys: d.list(() => d.pick(keys), 1, 5) }), async ({ layer, keys: list }) => {
    // 收缩时重放：先把上一个例子留下的浮层收干净。
    for (let n = 0; n < 4 && await depth() > 0; n++) await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open], :popover-open')).toHaveCount(0);
    // dialog 的 close 事件下一帧才到，抢在它前面再开会被它关掉。
    await still(page);
    const before = await under();
    await layers[layer]();
    // 大卡挂上和打开不在同一帧。
    await expect.poll(depth).toBe(1);
    const stacked = 1;
    for (const key of list) {
      // 菜单不是模态的：带修饰键的快捷键本来就照走，只管打字和 Esc。
      if (layer === 'menu' && key.length > 1) continue;
      if (key.startsWith('cmd:')) await page.evaluate(detail => { window.dispatchEvent(new CustomEvent('yuan:command', { detail })); }, key.slice(4));
      else await page.keyboard.press(key);
    }
    await page.waitForTimeout(100);
    expect(await under()).toBe(before);
    expect(await depth()).toBe(stacked);
    await page.keyboard.press('Escape');
    await expect.poll(depth).toBe(stacked - 1);
    await page.waitForTimeout(100);
    expect(await under()).toBe(before);
    if (layer === 'menu') menus++; else modal++;
  }, { runs: 18 });
  expect(modal).toBeGreaterThanOrEqual(6);
  expect(menus).toBeGreaterThanOrEqual(3);
});
