// 看板交互打磨：坏路由不白屏、搜索方向键、大卡的快捷键和退场、Esc 一层一层、发送钮和焦点、草稿分对话、窄窗左栏自动收、左栏滑动。
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import { auditPage, filterKnown, describeAudit } from './audit.ts';
import { openSettings, closeSettings } from './shared.ts';

const mod = (key: string) => `ControlOrMeta+${key}`;
const side = (page: Page) => page.locator('nav.side');
const board = (page: Page) => page.locator('main.board');
const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const sideChats = (page: Page) => side(page).locator('.side-subs button.side-row');

test('留在本地的坏路由不白屏：看板还在，右栏写「读取失败」，没有页面错误', async ({ page, yuan }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await yuan.open(page);
  await page.evaluate(() => localStorage.setItem('yuan.route', JSON.stringify({ panel: 'tasks', tab: 'today', stack: [{ kind: 'file', id: 'no-such-file' }] })));
  await page.reload();
  await expect(page.getByRole('button', { name: '设置', exact: true })).toBeVisible();
  await expect(page.locator('#workspace .preview-note')).toHaveText('读取失败');
  expect(errors).toEqual([]);
});

test('⌘K 之后方向键选结果：第一项是当前项，↓ 换，回车开当前项，再按 ⌘K 全选旧查询', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '搜索甲任务');
  await yuan.dispatch(page, '搜索乙任务');
  await page.keyboard.press(mod('k'));
  await page.locator('#side-search').fill('搜索');
  const hits = side(page).getByRole('option');
  await expect(hits).toHaveCount(2);
  await expect(hits.nth(0)).toHaveAttribute('data-active', '');
  await expect(hits.nth(1)).not.toHaveAttribute('data-active');
  await page.keyboard.press('ArrowDown');
  await expect(hits.nth(1)).toHaveAttribute('data-active', '');
  await expect(hits.nth(0)).not.toHaveAttribute('data-active');
  const title = (await hits.nth(1).textContent())?.trim() ?? '';
  expect(title).toMatch(/搜索[甲乙]任务/);
  await page.keyboard.press('Enter');
  await expect(page.locator('#workspace .thread-title')).toContainText(title);
  await page.keyboard.press(mod('k'));
  await expect(page.locator('#side-search')).toBeFocused();
  const selected = await page.evaluate(() => { const i = document.getElementById('side-search') as HTMLInputElement; return [i.selectionStart, i.selectionEnd, i.value.length]; });
  expect(selected).toEqual([0, 2, 2]);
});

test('大卡开着时快捷键不动背后：⌘N 没开旁聊，设置还开着', async ({ page, yuan }) => {
  await yuan.open(page);
  const before = await sideChats(page).count();
  await page.keyboard.press(mod(','));
  await expect(page.locator('#settings')).toBeVisible();
  await page.keyboard.press(mod('n'));
  await expect(page.locator('#settings')).toBeVisible();
  await expect(sideChats(page)).toHaveCount(before);
});

test('大卡关的时候内容留到退场结束：Esc 那一刻还开着、带 data-closing、内容在，稍后才真关', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.keyboard.press(mod(','));
  await expect(page.locator('#settings')).toBeVisible();
  // 按之前就盯着：机器慢时按完再问，退场已经走完了。
  const watch = await page.evaluateHandle(() => {
    const d = document.getElementById('settings') as HTMLDialogElement;
    return { closing: new Promise<{ open: boolean; kids: number }>(ok => {
      new MutationObserver((_, o) => { if (!d.hasAttribute('data-closing')) return; o.disconnect(); ok({ open: d.open, kids: d.childElementCount }); }).observe(d, { attributes: true });
    }) };
  });
  await page.keyboard.press('Escape');
  const now = await watch.evaluate(w => w.closing);
  expect(now.open).toBe(true);
  expect(now.kids).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => { const d = document.getElementById('settings') as HTMLDialogElement; return [d.open, d.hasAttribute('data-closing')]; })).toEqual([false, false]);
});

test('Esc 一次只关一层：消息菜单开着、焦点在触发钮上，Esc 只收菜单，右栏还在任务详情', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page);
  await page.getByLabel('工人任务：浏览器任务', { exact: true }).click();
  const back = page.getByLabel('返回任务列表');
  await expect(back).toBeVisible();
  const more = page.locator('.msg-bar-btn[aria-label="更多"]').last();
  await page.locator('.msg').last().hover();
  await more.click();
  await expect(page.locator(':popover-open')).toHaveCount(1);
  await more.focus();
  await page.keyboard.press('Escape');
  await expect(page.locator(':popover-open')).toHaveCount(0);
  await expect(back).toBeVisible();
});

test('鼠标点发送后光标回输入框', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('随便说点什么');
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(box(page)).toBeFocused();
});

test('草稿各条对话各一份：旁聊是空的，回元还在，刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('给元的半句');
  await page.keyboard.press(mod('n'));
  await expect(sideChats(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue('');
  await box(page).fill('旁聊的半句');
  await page.keyboard.press(mod('1'));
  await expect(box(page)).toHaveValue('给元的半句');
  await page.reload();
  await expect(box(page)).toHaveValue('给元的半句');
});

test('窗口挤时左栏自动收：900 宽时 data-side 不是 open、对话栏 ≥ 420、偏好不改，拉宽回来', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(board(page)).not.toHaveAttribute('data-side', 'open');
  // 左栏滑走的 320ms 里对话栏还在变宽，等它停下来再量。
  await expect.poll(async () => (await page.locator('.board-chat').boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(420);
  expect(await page.evaluate(() => localStorage.getItem('yuan.side'))).not.toBe('false');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(board(page)).toHaveAttribute('data-side', 'open');
});

test('左栏开合时对话列是滑过去的：左边缘 30 帧里至少 5 个不同位置且单调，最后落在停稳的位置', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  await closeRight(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  const xs = await page.evaluate(async () => {
    const column = document.querySelector('.chat-column') as HTMLElement;
    const out: number[] = [];
    (document.querySelector('button[aria-label="收起侧边栏"]') as HTMLElement).click();
    await new Promise<void>(done => { const tick = () => { out.push(Math.round(column.getBoundingClientRect().left)); if (out.length < 30) requestAnimationFrame(tick); else done(); }; requestAnimationFrame(tick); });
    return out;
  });
  expect(new Set(xs).size).toBeGreaterThanOrEqual(5);
  const steps = xs.slice(1).map((x, i) => x - (xs[i] ?? 0)).filter(d => d !== 0);
  expect(steps.every(d => d < 0) || steps.every(d => d > 0), `不单调 ${xs}`).toBe(true);
  expect(xs.at(-1)).toBe(await page.evaluate(() => Math.round((document.querySelector('.chat-column') as HTMLElement).getBoundingClientRect().left)));
});

test('发送和停是同一个钮：打字时的节点，发出去变成「停」还是它', async ({ page, yuan }) => {
  await yuan.open(page);
  const gate = createGate();
  yuan.llm.plan.push({ text: '慢慢回复', pauseAfterChars: 1, gate });
  try {
    await box(page).fill('开始');
    const go = await page.locator('.composer .bar-go').elementHandle();
    await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('form.composer button.composer-stop')).toBeVisible();
    expect(await go?.evaluate(n => [n.isConnected, n.getAttribute('aria-label')])).toEqual([true, '停']);
  } finally { gate.release(); }
});

test('⌘K 后立刻打字：字全进搜索框，输入框是空的', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await page.keyboard.press(mod('k'));
  await page.keyboard.type('ab');
  await expect(page.locator('#side-search')).toHaveValue('ab');
  await expect(box(page)).toHaveValue('');
});

test('左栏收着时 ⌘K：展开左栏并聚焦搜索框，字进搜索框', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
  await page.keyboard.press(mod('k'));
  await page.keyboard.type('ab');
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect(page.locator('#side-search')).toBeFocused();
  await expect(page.locator('#side-search')).toHaveValue('ab');
  await expect(box(page)).toHaveValue('');
});

test('气泡的边和输入框的边在一条线上：我的气泡右边缘、元的气泡左边缘对齐输入框', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await yuan.open(page);
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  for (const text of ['第一句', '第二句', '第三句', '第四句', '第五句', '第六句', '第七句', '第八句']) {
    yuan.llm.plan.push({ text: `回${text}：${'这是一段比较长的回复。'.repeat(8)}` });
    await yuan.send(page, text);
  }
  // 最后一句回完才量：消息还在换上来时量不到。
  await expect(page.locator('.msg-yuan').last()).toContainText('回第八句');
  const log = page.locator('.chat-log');
  const [scrollH = 0, clientH = 0] = await log.evaluate(n => [n.scrollHeight, n.clientHeight]);
  expect(scrollH).toBeGreaterThan(clientH);
  const composer = await page.locator('form.composer').boundingBox();
  if (!composer) throw new Error("没量到 composer");
  const mine = await page.locator('.msg-banz').last().boundingBox();
  if (!mine) throw new Error("没量到 mine");
  const theirs = await page.locator('.msg-yuan').last().boundingBox();
  if (!theirs) throw new Error("没量到 theirs");
  const rightGap = Math.abs(mine.x + mine.width - (composer.x + composer.width));
  const leftGap = Math.abs(theirs.x - composer.x);
  expect(rightGap, `右边缘差 ${rightGap}`).toBeLessThanOrEqual(1);
  expect(leftGap, `左边缘差 ${leftGap}；composer ${JSON.stringify(composer)} 元 ${JSON.stringify(theirs)} 我 ${JSON.stringify(mine)}`).toBeLessThanOrEqual(1);
});

test('⌃⌘S 开合左栏：按一下收起、再按展开；开着设置时不动；单按 ⌘S 不触发', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await page.keyboard.press('Meta+s');
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await page.keyboard.press('Control+Meta+s');
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
  await page.keyboard.press('Control+Meta+s');
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await page.keyboard.press(mod('Comma'));
  await expect(page.locator('dialog#settings')).toHaveJSProperty('open', true);
  await page.keyboard.press('Control+Meta+s');
  await expect(board(page)).toHaveAttribute('data-side', 'open');
});

test('底线：主界面、任务详情、设置三个分区里没有低于 4.5:1 的字、不到 28 的可点范围、缺按下态的钮（日夜各一遍）', async ({ page, yuan }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  yuan.llm.plan.push({ text: '回一句：收到。' }, { text: '再回一句：好的。' });
  await yuan.send(page, '第一句');
  await yuan.send(page, '第二句');
  await yuan.dispatch(page, '底线任务');
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  const problems: string[] = [];
  const scan = async (screen: string) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(500);
      for (const line of describeAudit(filterKnown(await auditPage(page)))) problems.push(`${screen}·${scheme === 'light' ? '日' : '夜'}：${line}`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  await scan('主界面');
  await page.getByLabel('工人任务：底线任务', { exact: true }).click();
  await expect(page.getByLabel('返回任务列表')).toBeVisible();
  await scan('任务详情');
  await page.getByLabel('返回任务列表').click();
  for (const id of ['usage', 'models', 'connectors'] as const) {
    await openSettings(page, id);
    await page.waitForTimeout(500);
    await scan(`设置-${id}`);
    if (id === 'connectors') {
      // 连接器行里的计数：悬停时底色深一档，也要够。
      const row = page.locator('#settings button.mcp-main', { has: page.locator('.mcp-count') }).first();
      if (await row.count()) {
        await row.hover();
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.waitForTimeout(500);
          await row.hover();
          for (const t of (await auditPage(page)).text.filter(x => x.sig.includes('mcp-count'))) problems.push(`设置-connectors 悬停·${scheme === 'light' ? '日' : '夜'}：对比度 ${t.ratio}（要 ${t.need}）${t.sig}「${t.sample}」`);
        }
        await page.emulateMedia({ colorScheme: 'light' });
      }
    }
  }
  await closeSettings(page);
  expect(problems, problems.join('\n')).toEqual([]);
});

test('底线：搜索结果的分组小标题、左栏行的时间都够 4.5:1', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '搜索甲任务');
  await expect(side(page).locator('.side-row-time').first()).toBeVisible();
  const lowIn = async (cls: string) => (await auditPage(page)).text.filter(t => t.sig.includes(cls)).map(t => `${t.ratio} ${t.sig}「${t.sample}」`);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(500);
    expect(await lowIn('side-row-time'), `左栏行的时间·${scheme}`).toEqual([]);
  }
  await page.keyboard.press(mod('k'));
  await page.locator('#side-search').fill('搜索');
  await expect(side(page).locator('.side-group-title').first()).toBeVisible();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(500);
    expect(await lowIn('side-group-title'), `搜索分组标题·${scheme}`).toEqual([]);
  }
});

// 左右栏开合时对话列每帧变宽：过渡期间对话列挂 data-moving，停稳后摘掉并把阅读位置摆回去。右栏关着、窗口够宽时左栏开合列宽不变，走滑（data-glide），不挂 data-moving。
const log = (page: Page) => page.locator('.chat-log');
// 右栏关着。
async function closeRight(page: Page) {
  if (await tasksToggle(page).getAttribute('aria-pressed') === 'true') await tasksToggle(page).click();
  await expect(board(page)).not.toHaveAttribute('data-workspace', 'open');
  await settle(page);
}
const MOVES: [string, (page: Page) => Promise<void>][] = [
  ['收左栏', page => page.getByRole('button', { name: '收起侧边栏', exact: true }).click()],
  ['展左栏', page => page.getByRole('button', { name: '展开侧边栏', exact: true }).click()],
  ['收右栏', page => page.getByRole('button', { name: '收起右栏', exact: true }).click()],
  ['开右栏', page => tasksToggle(page).click()],
];

async function openLongChat(page: Page, yuan: { llm: { plan: unknown[] }; send: (page: Page, text: string) => Promise<void> }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await (yuan as unknown as { open: (page: Page) => Promise<void> }).open(page);
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  const ratio = () => log(page).evaluate(n => n.scrollHeight / n.clientHeight);
  for (let i = 1; i <= 40 && await ratio() < 5; i++) {
    const replies = await page.locator('.msg-yuan').count();
    yuan.llm.plan.push({ text: `回第${i}句：${'这是一段比较长的回复。'.repeat(12)}` });
    await yuan.send(page, `第${i}句`);
    await expect(page.locator('.msg-yuan')).toHaveCount(replies + 1);
  }
  expect(await ratio()).toBeGreaterThanOrEqual(4);
}

// 点完之后等过渡跑完：data-moving 和 data-glide 都没了，且对话列左边缘连续几帧不变。
async function settle(page: Page) {
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect.poll(() => page.evaluate(() => new Promise<boolean>(done => {
    const b = document.querySelector('.chat-column') as HTMLElement;
    const lefts: number[] = [];
    const tick = () => {
      lefts.push(b.getBoundingClientRect().left);
      if (lefts.length < 6) { requestAnimationFrame(tick); return; }
      done(!b.hasAttribute('data-moving') && !document.querySelector('.board')?.hasAttribute('data-glide') && lefts.every(x => x === lefts[0]));
    };
    requestAnimationFrame(tick);
  }))).toBe(true);
}

for (const [name, close, label] of [
  ['左栏', '收起侧边栏', '展开侧边栏'],
  ['右栏', '收起右栏', null],
] as const) {
  test(`${name}开合时对话列宽会变，挂 data-moving、停稳后摘掉`, async ({ page, yuan }) => {
    test.setTimeout(180_000);
    await openLongChat(page, yuan);
    // 点之前就开始记：机器慢时点完再记，动画已经走完了。记到挂上又摘掉为止。
    const frames = () => page.evaluateHandle(() => {
      const b = document.querySelector('.chat-column') as HTMLElement;
      const out: boolean[] = [];
      const done = new Promise<boolean[]>(ok => {
        const tick = () => { out.push(b.hasAttribute('data-moving')); if (out.includes(true) && !out.at(-1)) ok(out); else requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
      });
      return { done };
    });
    const run = async (click: () => Promise<void>) => {
      const watch = await frames();
      await click();
      const out = await watch.evaluate(w => w.done);
      expect(out.filter(Boolean).length, 'data-moving 为真的帧数').toBeGreaterThan(3);
    };
    await run(() => page.getByRole('button', { name: close, exact: true }).click());
    await settle(page);
    await run(() => (label ? page.getByRole('button', { name: label, exact: true }) : tasksToggle(page)).click());
  });
}

test('对话滚在底时，左右栏开合后还贴底', async ({ page, yuan }) => {
  test.setTimeout(180_000);
  await openLongChat(page, yuan);
  const gap = () => log(page).evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight);
  await log(page).evaluate(n => { n.scrollTop = n.scrollHeight; });
  expect(await gap()).toBeLessThanOrEqual(1);
  for (const [step, move] of MOVES) {
    await move(page);
    await settle(page);
    expect(await gap(), `${step}后离底 ${await gap()}`).toBeLessThanOrEqual(1);
  }
});

test('在看历史时，左右栏开合后视口里第一条消息在屏幕上不动', async ({ page, yuan }) => {
  test.setTimeout(180_000);
  await openLongChat(page, yuan);
  await log(page).evaluate(n => { n.scrollTop = n.scrollHeight * 0.4; });
  await page.evaluate(() => {
    const l = document.querySelector('.chat-log') as HTMLElement;
    const edge = l.getBoundingClientRect().top;
    const first = [...(l.querySelector('.chat-column') as HTMLElement).children].find(c => c.getBoundingClientRect().bottom > edge) as HTMLElement;
    first.dataset.probe = '';
  });
  const top = () => page.evaluate(() => (document.querySelector('[data-probe]') as HTMLElement).getBoundingClientRect().top);
  const start = await top();
  for (const [step, move] of MOVES) {
    await move(page);
    await settle(page);
    const now = await top();
    expect(Math.abs(now - start), `${step}后第一条的 top ${start} -> ${now}`).toBeLessThanOrEqual(1);
  }
});

test('对话栏窄了元的消息不显示时间，宽回来又显示', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  const replies = await page.locator('.msg-yuan').count();
  yuan.llm.plan.push({ text: '回一句' });
  await yuan.send(page, '你好');
  await expect(page.locator('.msg-yuan')).toHaveCount(replies + 1);
  const when = page.locator('.msg-yuan').last().locator('.msg-when');
  const columnWidth = () => page.locator('.chat-column').evaluate(n => n.getBoundingClientRect().width);
  const check = async (visible: boolean) => {
    await page.locator('.msg-yuan').last().hover();
    if (visible) await expect(when).toBeVisible(); else await expect(when).toBeHidden();
  };
  await check(true);
  // 右栏开着、窗口收到 880：左栏自动收起之后对话列还剩不到 540。
  if (await tasksToggle(page).getAttribute('aria-pressed') !== 'true') await tasksToggle(page).click();
  await page.setViewportSize({ width: 880, height: 900 });
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  await settle(page);
  expect(await columnWidth()).toBeLessThan(540);
  await check(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  await settle(page);
  expect(await columnWidth()).toBeGreaterThan(600);
  await check(true);
});

// 左栏开合、右栏关、窗口够宽：列宽不变，布局一步到位，对话列用位移滑到位。
type Row = { left: number; width: number; glide: boolean; moving: boolean; tag: string };
async function sample(page: Page, steps: [number, string][], n = 40) {
  return page.evaluate(async ({ steps, n }) => {
    const column = document.querySelector('.chat-column') as HTMLElement;
    const root = document.querySelector('.board') as HTMLElement;
    const out: Row[] = [];
    const rec = (tag: string) => { const r = column.getBoundingClientRect(); out.push({ left: r.left, width: r.width, glide: root.hasAttribute('data-glide'), moving: column.hasAttribute('data-moving'), tag }); };
    const press = (label: string) => (document.querySelector(`button[aria-label="${label}"]`) as HTMLElement).click();
    const t0 = performance.now();
    const queue = steps.slice(1);
    press(steps[0]?.[1] ?? '');
    // React 19 点击后的提交在微任务里：等一拍再量，量到的是提交之后、下一帧之前。
    await null;
    rec(steps[0]?.[1] ?? '');
    for (let k = 1; k < n; k++) {
      await new Promise(r => requestAnimationFrame(r));
      let tag = '';
      const due = queue[0];
      if (due && performance.now() - t0 >= due[0]) { tag = due[1]; queue.shift(); press(tag); await null; }
      rec(tag);
    }
    return out;
  }, { steps, n });
}
const leftNow = (page: Page) => page.locator('.chat-column').evaluate(n => Math.round(n.getBoundingClientRect().left * 100) / 100);
async function expectClean(page: Page) {
  await settle(page);
  await expect(board(page)).not.toHaveAttribute('data-glide');
  expect(await board(page).evaluate(n => n.style.getPropertyValue('--glide-space'))).toBe('');
  for (const sel of ['.chat-column', '.composer-dock']) expect(await page.locator(sel).evaluate(n => n.getAnimations().length), `${sel} 的动画`).toBe(0);
}
const monotone = (xs: number[]) => { const d = xs.slice(1).map((x, i) => x - (xs[i] ?? 0)).filter(x => Math.abs(x) > 0.01); return d.every(x => x > 0) || d.every(x => x < 0); };

async function openWide(page: Page, yuan: { open: (page: Page) => Promise<void> }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  await closeRight(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
}

for (const [name, label] of [['收起', '收起侧边栏'], ['展开', '展开侧边栏']] as const) {
  test(`${name}左栏（右栏关、窗口宽）走滑：data-glide 中途在、最后不在，全程没有 data-moving、列宽不变、左边缘逐帧单调变`, async ({ page, yuan }) => {
    await openWide(page, yuan);
    if (label === '展开侧边栏') { await page.getByRole('button', { name: '收起侧边栏', exact: true }).click(); await expectClean(page); }
    const from = await leftNow(page);
    const rows = await sample(page, [[0, label]]);
    expect(rows.some(r => r.glide), 'data-glide 中途在').toBe(true);
    expect(rows.some(r => r.moving), 'data-moving 不该出现').toBe(false);
    // transform 带来的浮点误差在 1e-4 量级。
    expect(new Set(rows.map(r => r.width.toFixed(1))).size, `列宽 ${[...new Set(rows.map(r => r.width))]}`).toBe(1);
    expect(new Set(rows.map(r => r.left)).size).toBeGreaterThanOrEqual(8);
    expect(monotone(rows.map(r => r.left)), `left 不单调 ${rows.map(r => r.left.toFixed(1))}`).toBe(true);
    await expectClean(page);
    expect(rows.at(-1)?.glide).toBe(false);
    const to = await leftNow(page);
    expect(to).not.toBe(from);
    expect(rows.at(-1)?.left).toBeCloseTo(to, 1);
  });
}

test('滑到一半反向：收起跑到一半点展开，最后和直接展开位置一样、没有残留', async ({ page, yuan }) => {
  await openWide(page, yuan);
  const open = await leftNow(page);
  const rows = await sample(page, [[0, '收起侧边栏'], [120, '展开侧边栏']], 50);
  expect(rows.some(r => r.moving)).toBe(false);
  expect(Math.min(...rows.map(r => r.left)), '中途确实往收起的方向走过').toBeLessThan(open - 1);
  await expectClean(page);
  await expect(board(page)).toHaveAttribute('data-side', 'open');
  expect(await leftNow(page)).toBe(open);
});

test('滑到一半点开右栏：data-glide 当场没了，改走 data-moving，最后布局正确、没有残留', async ({ page, yuan }) => {
  await openWide(page, yuan);
  const rows = await sample(page, [[0, '收起侧边栏'], [120, '任务']], 60);
  const at = rows.findIndex(r => r.tag === '任务');
  expect(at).toBeGreaterThan(0);
  expect(rows.slice(1, at).some(r => r.glide), '点之前在滑').toBe(true);
  expect(rows[at]?.glide, '点的那一帧 data-glide 已没').toBe(false);
  expect(rows.slice(at).some(r => r.moving)).toBe(true);
  await expectClean(page);
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  const after = { left: await leftNow(page), width: await page.locator('.chat-column').evaluate(n => n.getBoundingClientRect().width) };
  // 和直接载入同一状态比：收起左栏、右栏开着。
  await page.reload();
  await expect(board(page)).toHaveAttribute('data-side', 'collapsed');
  await expect(board(page)).toHaveAttribute('data-workspace', 'open');
  await settle(page);
  expect({ left: await leftNow(page), width: await page.locator('.chat-column').evaluate(n => n.getBoundingClientRect().width) }).toEqual(after);
});
