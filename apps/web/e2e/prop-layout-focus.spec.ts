// 焦点和栏宽：随机的操作顺序、窗口尺寸、指针事件下，光标和三栏得守住的几条。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });
const board = (page: Page) => page.locator('main.board');
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const sendButton = (page: Page) => page.locator('form.composer').getByRole('button', { name: '发送', exact: true });
const mod = (key: string) => `ControlOrMeta+${key}`;

test('不管回车、点钮、带引用、带附件还是补一句，发出去后光标都在输入框', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await expect(page.locator('article.msg-yuan', { hasText: '任务已经记下' })).toBeVisible();
  const used: string[] = [];
  const ways = ['plain', 'reply', 'file', 'steer'] as const;
  let n = 0;
  for (const way of ways) for (const by of ['key', 'click'] as const) {
    n++;
    await expect(page.locator('.composer .composer-stop')).toHaveCount(0);
    if (way === 'reply') {
      await page.locator('article.msg-yuan[data-acts]').last().hover();
      await page.locator('article.msg-yuan[data-acts]').last().getByRole('button', { name: '回复', exact: true }).click();
    }
    if (way === 'file') await page.locator('input[type=file]').setInputFiles({ name: `${n}.txt`, mimeType: 'text/plain', buffer: Buffer.from('内容') });
    if (way === 'steer') await page.locator('button.taskline-steer').first().click();
    await box(page).fill(`第${n}句`);
    if (by === 'key') await box(page).press('Enter');
    else {
      // 从别处点过来：点钮那一下浏览器会把焦点给钮。
      await page.locator('.who-main').focus();
      await sendButton(page).click();
    }
    await expect(box(page), `${way}/${by}`).toHaveValue('');
    await expect(box(page), `${way}/${by}`).toBeFocused();
    used.push(`${way}/${by}`);
  }
  expect(used).toHaveLength(8);
});

test('新建对话、新建 bot、开旁聊、元开旁聊，落地后光标都在输入框', async ({ page, yuan }) => {
  yuan.mac.folders.pick = async () => yuan.repo;
  await yuan.open(page);
  const side = page.locator('nav.side');
  const plus = side.getByRole('button', { name: '旁聊', exact: true });
  const menu = async (name: string) => { await plus.click({ button: 'right' }); await page.getByRole('menuitem', { name, exact: true }).click(); };
  const landed: string[] = [];
  const arrive = async (how: string, go: () => Promise<void>, name: RegExp) => {
    await go();
    await expect(page.locator('dialog:modal'), how).toHaveCount(0);
    await expect(page.locator('button.who-main, div.who-main').first(), how).toHaveAttribute('aria-label', name);
    await expect(box(page), how).toBeFocused();
    landed.push(how);
    await page.keyboard.press(mod('1'));
    await expect(box(page)).toHaveAttribute('aria-label', '写给元的消息');
  };
  let bot = 0;
  for (const by of ['menu', 'key'] as const) {
    await arrive(`新建bot/${by}`, async () => {
      await menu('新建 bot');
      await page.getByRole('textbox', { name: '名字' }).fill(`岗位${++bot}`);
      const create = page.locator('dialog:modal').getByRole('button', { name: '创建', exact: true });
      if (by === 'menu') await create.click(); else await page.keyboard.press('Enter');
    }, /岗位/);
    await arrive(`旁聊/${by}`, async () => { if (by === 'menu') await menu('旁聊'); else await page.keyboard.press(mod('n')); }, /./);
  }
  await arrive('新建对话', async () => {
    await page.keyboard.press(mod('Shift+n'));
    const card = page.locator('#new-conversation');
    await card.getByRole('radio', { name: /Hermes/ }).click();
    await card.locator('.new-conv-folder').click();
    await card.getByRole('button', { name: '创建', exact: true }).click();
  }, /./);
  yuan.llm.plan.push({ toolCalls: [{ name: 'open_side', arguments: { title: '出门去哪', about: '挑地方' } }] }, { text: '开好了。' });
  await arrive('元开旁聊', async () => { await box(page).fill('另开一条'); await sendButton(page).click(); }, /出门去哪|./);
  expect(landed).toHaveLength(6);
});

test('左栏开着收着、右栏刚换页、帧来得多晚，⌘K 后打的字全进搜索框', async ({ page, yuan }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __lag: number };
    w.__lag = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = cb => w.__lag === 0 ? raf(cb) : window.setTimeout(() => raf(cb), w.__lag);
    window.cancelAnimationFrame = (orig => (id: number) => { clearTimeout(id); orig(id); })(window.cancelAnimationFrame.bind(window));
  });
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await expect(page.locator('article.msg-yuan', { hasText: '任务已经记下' })).toBeVisible();
  let landing = 0; let hidden = 0;
  await forAll((d) => ({ side: d.bool(), page: d.pick(['none', 'closed', 'open'] as const), lag: d.pick([0, 120, 300]), text: d.pick(['ab', 'xyz', 'q']) }), async ({ side, page: before, lag, text }) => {
    await page.evaluate(([s, w]) => { localStorage.clear(); localStorage.setItem('yuan.side', s as string); localStorage.setItem('yuan.workspace', w as string); }, [String(side), String(before === 'open')]);
    await page.reload();
    await expect(box(page)).toBeVisible();
    await page.evaluate(ms => { (window as unknown as { __lag: number }).__lag = ms; }, lag);
    if (before !== 'none') {
      // 点任务行是往右栏推一页：下一帧会把焦点落到那一页的返回钮上。
      await page.getByLabel('工人任务：长活', { exact: true }).click();
      // 页换上来了再按；换页过渡还没落地时按的那一种在下面单独一条。
      await expect(page.locator('#workspace .thread-title')).toBeVisible();
      if (lag > 0) landing++;
    }
    if (!side) hidden++;
    await page.keyboard.press(mod('k'));
    await page.keyboard.type(text);
    await page.waitForTimeout(lag + 120);
    await expect(page.locator('#side-search')).toHaveValue(text, { timeout: 1000 });
    await expect(page.locator('#side-search')).toBeFocused({ timeout: 1000 });
    await expect(box(page)).toHaveValue('', { timeout: 1000 });
  }, { runs: 14 });
  expect(landing).toBeGreaterThanOrEqual(3);
  expect(hidden).toBeGreaterThanOrEqual(3);
});

test('点开任务页、从详情返回列表的过渡还没落地就按 ⌘K：焦点留在搜索框；没按就落在新那一页上', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await expect(page.locator('article.msg-yuan', { hasText: '任务已经记下' })).toBeVisible();
  const row = '[aria-label="工人任务：长活"]';
  const back = '#workspace [aria-label="返回任务列表"]';
  const head = page.locator('.ws-page .thread-head .icon-btn').first();
  /** 同一个任务里点完紧接着按：过渡的回调还没跑。 */
  const clickThenSearch = (selector: string) => page.evaluate(s => {
    (document.activeElement as HTMLElement).blur();
    (document.querySelector(s) as HTMLElement).click();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  }, selector);
  const staysInSearch = async () => {
    await page.waitForTimeout(500);
    await expect(page.locator('#side-search')).toBeFocused({ timeout: 1000 });
  };
  await page.locator(row).first().click();
  await expect(head).toBeFocused();
  await clickThenSearch(back);
  await expect(page.locator('#workspace .ws-tabs')).toBeVisible();
  await staysInSearch();
  await clickThenSearch(row);
  await expect(page.locator('#workspace .thread-title')).toBeVisible();
  await staysInSearch();
});

const chatWidth = (page: Page) => page.locator('.board-chat').evaluate(n => n.getBoundingClientRect().width);
const stored = (page: Page) => page.evaluate(() => ['yuan.side', 'yuan.side-width', 'yuan.ws-width'].map(k => localStorage.getItem(k)));
/** 连续几帧宽度不变才算停稳。 */
const still = (page: Page) => page.evaluate(() => new Promise<void>(done => {
  const el = document.querySelector('.board-chat') as HTMLElement; let last = -1; let same = 0;
  const tick = () => { const w = el.getBoundingClientRect().width; same = w === last ? same + 1 : 0; last = w; if (same >= 8) done(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));

test('窗口宽过窄屏、右栏开合怎么换，对话栏不小于 360 且存下的偏好不动', async ({ page, yuan }) => {
  await yuan.open(page);
  let squeezed = 0;
  await forAll((d) => ({
    width: d.int(761, 1600), open: d.bool(), ws: d.pick([null, 300, 520, 900, 1400]), side: d.pick([null, 200, 280, 400, 480]),
    then: d.list(() => ({ width: d.int(761, 1600), toggle: d.bool() }), 0, 3),
  }), async ({ width, open, ws, side, then }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(([o, w, s]) => {
      localStorage.clear(); localStorage.setItem('yuan.workspace', o as string);
      if (w !== 'null') localStorage.setItem('yuan.ws-width', w as string);
      if (s !== 'null') localStorage.setItem('yuan.side-width', s as string);
    }, [String(open), String(ws), String(side)]);
    await page.reload();
    await expect(box(page)).toBeVisible();
    const prefs = await stored(page);
    const check = async (w: number) => {
      await still(page);
      expect(await chatWidth(page), `窗口 ${w}`).toBeGreaterThanOrEqual(359.5);
      if (await board(page).getAttribute('data-side') !== 'open') squeezed++;
      expect(await stored(page), `窗口 ${w}`).toEqual(prefs);
    };
    await check(width);
    for (const step of then) {
      await page.setViewportSize({ width: step.width, height: 800 });
      if (step.toggle) await tasksToggle(page).click();
      await check(step.width);
    }
  }, { runs: 12 });
  expect(squeezed).toBeGreaterThanOrEqual(3);
});

test('右栏关着、存的左栏 480、窗口收到 780：对话栏还有 360，偏好不动，拉宽了左栏自己回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.setViewportSize({ width: 780, height: 800 });
  await page.evaluate(() => { localStorage.clear(); localStorage.setItem('yuan.workspace', 'false'); localStorage.setItem('yuan.side', 'true'); localStorage.setItem('yuan.side-width', '480'); });
  await page.reload();
  await expect(box(page)).toBeVisible();
  const kept = async () => expect((await stored(page)).slice(0, 2)).toEqual(['true', '480']);
  await still(page);
  expect(await chatWidth(page)).toBeGreaterThanOrEqual(359.5);
  await kept();
  // 840 刚好放得下 480 加 360。
  for (const [width, side] of [[1200, 'open'], [839, 'collapsed'], [840, 'open']] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect(board(page), `窗口 ${width}`).toHaveAttribute('data-side', side);
    await still(page);
    expect(await chatWidth(page), `窗口 ${width}`).toBeGreaterThanOrEqual(359.5);
    if (side === 'open') await expect.poll(() => page.locator('nav.side').evaluate(n => (n as HTMLElement).offsetWidth), { message: `窗口 ${width}` }).toBe(480);
    await kept();
  }
});

test('左栏收着时，指针怎么经过左缘、出窗、掠过侧栏钮，左栏都不滑出', async ({ page, yuan }) => {
  await page.addInitScript(() => { localStorage.setItem('yuan.side', 'false'); });
  await yuan.open(page);
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
  const toggle = page.locator('.chat-head button[aria-label="展开侧边栏"]');
  const at = await toggle.boundingBox();
  if (!at) throw new Error('没量到侧栏钮');
  const x = at.x + at.width / 2; const y = at.y + at.height / 2;
  await page.evaluate(() => {
    const w = window as unknown as { __peeked: number; __dwell: number[] };
    w.__peeked = 0; w.__dwell = [];
    const board = document.querySelector('main.board') as HTMLElement;
    new MutationObserver(() => { if (board.dataset.side !== 'collapsed') w.__peeked++; }).observe(board, { attributes: true, attributeFilter: ['data-side'] });
    const button = document.querySelector('.chat-head button[aria-label="展开侧边栏"]') as HTMLElement;
    let since = 0;
    button.addEventListener('mouseenter', () => { since = performance.now(); });
    button.addEventListener('mouseleave', () => { w.__dwell.push(performance.now() - since); });
  });
  const read = () => page.evaluate(() => { const w = window as unknown as { __peeked: number; __dwell: number[] }; return { peeked: w.__peeked, dwell: w.__dwell }; });
  let edges = 0; let flicks = 0;
  await forAll((d) => d.list(() => ({ kind: d.pick(['edge', 'out', 'flick', 'roam'] as const), y: d.int(5, 790), x: d.int(0, 6), rest: d.pick([0, 40, 200]) }), 2, 8), async (ops) => {
    for (const op of ops) {
      if (op.kind === 'edge') { await page.mouse.move(op.x, op.y, { steps: 3 }); edges++; }
      else if (op.kind === 'out') { await page.mouse.move(2, op.y); await page.mouse.move(-60, op.y, { steps: 4 }); edges++; }
      else if (op.kind === 'flick') { await page.mouse.move(x, y); await page.mouse.move(x + 200, y + 200); flicks++; }
      else await page.mouse.move(200 + op.y, op.y, { steps: 3 });
      await page.waitForTimeout(op.rest);
    }
    await page.mouse.move(600, 400);
    await page.waitForTimeout(150);
    const seen = await read();
    // 机器卡到停过了 120 毫秒的那一掠不算数。
    if (seen.dwell.every(ms => ms < 110)) expect(seen.peeked).toBe(0);
    await page.evaluate(() => { const w = window as unknown as { __peeked: number; __dwell: number[] }; w.__peeked = 0; w.__dwell = []; });
  }, { runs: 14 });
  expect(edges).toBeGreaterThanOrEqual(10);
  expect(flicks).toBeGreaterThanOrEqual(5);
  await page.mouse.move(x, y);
  await expect(board(page)).toHaveAttribute('data-side', 'peek');
});

test('拖栏宽随便怎么结束，都不留拖动状态和监听，存的宽度等于显示的宽度', async ({ page, yuan }) => {
  await yuan.open(page);
  const ends: Record<string, number> = {};
  let saved = 0;
  await forAll((d) => ({ width: d.pick([1000, 1280, 1600]), pane: d.pick(['side', 'ws'] as const), moves: d.list(() => d.int(-900, 900), 0, 3), end: d.pick(['up', 'pointercancel', 'lostpointercapture', 'blur'] as const) }), async ({ width, pane, moves, end }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem('yuan.workspace', 'true'); });
    await page.reload();
    await expect(box(page)).toBeVisible();
    // 窗口窄到左栏只能滑出时没有左栏把手。
    const name = pane === 'side' && await board(page).getAttribute('data-side') === 'open' ? '左栏宽度' : '右栏宽度';
    const key = name === '左栏宽度' ? 'yuan.side-width' : 'yuan.ws-width';
    const paneAt = page.locator(name === '左栏宽度' ? 'nav.side' : 'aside.workspace');
    await still(page);
    const handle = await page.getByRole('separator', { name }).boundingBox();
    if (!handle) throw new Error('没有把手');
    const x = handle.x + handle.width / 2; const y = handle.y + handle.height / 2;
    const prop = () => board(page).evaluate((el, p) => el.style.getPropertyValue(p), name === '左栏宽度' ? '--side-width' : '--ws-width');
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const dx of moves) await page.mouse.move(x + dx, y, { steps: 3 });
    if (end === 'blur') await page.evaluate(() => { window.dispatchEvent(new Event('blur')); });
    else if (end !== 'up') await page.evaluate(([label, type]) => { document.querySelector(`[aria-label="${label}"]`)?.dispatchEvent(new PointerEvent(type as string)); }, [name, end]);
    else await page.mouse.up();
    ends[end] = (ends[end] ?? 0) + 1;
    await still(page);
    await expect(board(page)).not.toHaveAttribute('data-resizing', /.*/, { timeout: 1000 });
    const before = await prop();
    for (const dx of [40, -40]) await page.mouse.move(x + dx, y, { steps: 3 });
    await still(page);
    expect(await prop(), '结束后指针还在改宽').toBe(before);
    await page.mouse.up();
    const value = await page.evaluate(k => localStorage.getItem(k), key);
    const collapsed = await board(page).getAttribute(name === '左栏宽度' ? 'data-side' : 'data-workspace') !== 'open';
    if (!collapsed && value !== null && value !== 'null') {
      saved++;
      expect(Number(value)).toBe(await paneAt.evaluate(n => (n as HTMLElement).offsetWidth));
    }
  }, { runs: 20 });
  expect(Object.keys(ends)).toHaveLength(4);
  expect(saved).toBeGreaterThanOrEqual(4);
});
