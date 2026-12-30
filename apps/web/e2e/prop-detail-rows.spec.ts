// 右栏和任务行：名字、原因、命令、卡片多长多窄，该看见的看得全、不互相压。
import type { Page } from '@playwright/test';
import { test, expect, type Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';
import { present } from '../../core/test/helpers.ts';
import { createSchedule } from '../../core/src/scheduler/store.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const PIECES = ['调研', '把接口再核一遍，', 'abcdefghij'.repeat(5), ' ', 'pnpm check', '/very/long/path/without/any/space', 'W'.repeat(40)];
const settle = (page: Page) => page.evaluate(async () => {
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined)));
});
/** 右栏的宽直接改看板上的变量，和拖把手走的是同一个。 */
async function widen(page: Page, width: number, ws: number, height = 800) {
  await page.setViewportSize({ width, height });
  await page.locator('main.board').evaluate((el, w) => { el.style.setProperty('--ws-width', `${w}px`); }, ws);
  await settle(page);
}

test('任务行的名字再长、结论再长，名字露出来的不少于自己的宽和半行里小的那个', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await expect(page.locator('.chat-column button.taskline-main')).toBeVisible();
  let squeezed = 0;
  await forAll((d) => ({ name: `名${d.text(PIECES, 8)}`, text: `结${d.text(PIECES, 14)}`, width: d.int(390, 1500) }), async ({ name, text, width }) => {
    await page.setViewportSize({ width, height: 800 });
    await settle(page);
    const seen = await page.evaluate(([n, t]) => {
      const row = document.querySelector('.chat-column button.taskline-main') as HTMLElement;
      const nameEl = row.querySelector('.taskline-name') as HTMLElement; const textEl = row.querySelector('.taskline-text') as HTMLElement;
      nameEl.textContent = n as string; textEl.textContent = t as string;
      const css = getComputedStyle(row);
      return { shown: nameEl.getBoundingClientRect().width, own: nameEl.scrollWidth, row: row.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight), crowded: textEl.scrollWidth > textEl.clientWidth };
    }, [name, text]);
    expect(seen.shown).toBeGreaterThanOrEqual(Math.min(seen.own, seen.row * 0.5) - 1);
    if (seen.crowded) squeezed++;
  }, { runs: 30 });
  expect(squeezed).toBeGreaterThanOrEqual(10);
});

test.describe(() => {
  test.use({ workerScene: 'stream:6:30:1' });
  test('步骤的文字多长几行，收起时那一行都不超过一行高', async ({ page, yuan }) => {
    await yuan.open(page);
    await yuan.dispatch(page, '长活');
    await page.locator('.chat-column button.taskline-main').click();
    const detail = page.locator('.task-page');
    await expect(detail.locator('.trail-head[aria-expanded]').first()).toBeVisible();
    // 一站只有一步时那一步默认摊开，点一下收起。
    await detail.locator('button.trail-head[aria-expanded="false"]').first().click();
    const open = detail.locator('.step-row[aria-expanded="true"]');
    if (await open.count()) await open.first().click();
    await expect(detail.locator('.step-row[aria-expanded="false"]').first()).toBeVisible();
    let tall = 0;
    await forAll((d) => ({ text: `头${d.text([...PIECES, '\n', '\n\n'], 40)}`, width: d.int(800, 1500), ws: d.int(300, 640) }), async ({ text, width, ws }) => {
      await widen(page, width, ws);
      const heights = await page.evaluate(t => [...document.querySelectorAll<HTMLElement>('.task-page .step-row[aria-expanded="false"]')].map(row => {
        (row.querySelector('.step-text') as HTMLElement).textContent = t;
        return row.getBoundingClientRect().height;
      }), text);
      expect(heights.length).toBeGreaterThan(0);
      for (const h of heights) expect(h).toBeLessThanOrEqual(48);
      if (text.length > 120) tall++;
    }, { runs: 20 });
    expect(tall).toBeGreaterThanOrEqual(8);
  });
});

test('详情里塞多少卡、卡多高、窗口多矮，每张卡都不被压扁，卡底的钮滚得到', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '做完的', [['f1', '说明.md', '# 说明']]);
  await yuan.open(page);
  await openTaskDetail(page, id);
  let overflowed = 0;
  await forAll((d) => ({ cards: d.list(() => ({ lines: d.int(1, 30), cls: d.pick(['card', 'artifact', 'thread-end', 'said steer', 'held']) }), 1, 8), height: d.int(420, 900) }), async ({ cards, height }) => {
    await page.setViewportSize({ width: 1280, height });
    await settle(page);
    const seen = await page.locator('.task-page .thread-body').first().evaluate((body, list) => {
      for (const old of body.querySelectorAll('[data-probe]')) old.remove();
      for (const { lines, cls } of list) {
        const card = document.createElement('article'); card.className = cls; card.dataset.probe = ''; card.style.overflow = 'hidden';
        card.innerHTML = `${'<p>一行字</p>'.repeat(lines)}<button class="btn">验收</button>`;
        body.append(card);
      }
      const squeezed = [...body.children].filter(c => (c as HTMLElement).offsetHeight > 0 && c.scrollHeight > c.clientHeight + 1 && getComputedStyle(c).overflowY === 'hidden').length;
      let hidden = 0;
      for (const button of body.querySelectorAll('[data-probe] > button')) {
        button.scrollIntoView({ block: 'nearest' });
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (hit !== button) hidden++;
      }
      return { squeezed, hidden, over: body.scrollHeight > body.clientHeight };
    }, cards);
    expect([seen.squeezed, seen.hidden]).toEqual([0, 0]);
    if (seen.over) overflowed++;
  }, { runs: 25 });
  expect(overflowed).toBeGreaterThanOrEqual(12);
});

function seedPlanTask(yuan: Yuan) {
  const ids = ['甲', '乙'].map((title, n) => {
    const t = yuan.tickets.dispatch(`prop-${n}`, { title, goal: title, repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
    const a = present(yuan.tickets.latest(t.id));
    yuan.tickets.setState(t.id, 'running', null); yuan.tickets.transition(a.id, 'starting'); yuan.tickets.transition(a.id, 'running'); yuan.tickets.transition(a.id, 'completed');
    yuan.tickets.event(a.id, 'stop', { status: 'completed', reason: 'end_turn' }); yuan.tickets.setState(t.id, 'waiting_user', null);
    yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(t.id);
    return t.id;
  }) as [string, string];
  const at = new Date().toISOString(); const [first, second] = ids;
  yuan.tickets.setState(second, 'running', null);
  yuan.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.continue_from',json(?)) WHERE id=?").run(JSON.stringify({ ticket_id: first, title: '甲', worker: 'claude-code', reason: '核实没过' }), second);
  yuan.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','清单','thr-main','turn','[]','active',1,?,?)").run(at, at);
  const step = yuan.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES(?,'p',?,?,?,'完成','{}','[]',?,?,?)");
  step.run('p1', 'a', 0, '调研', 'passed', first, at); step.run('p2', 'b', 1, '重做', 'running', second, at);
  return second;
}

test('清单名、任务名和换人原因随便多长，详情头不压钮不出框，原因一个字不裁', async ({ page, yuan }) => {
  const id = seedPlanTask(yuan);
  await yuan.open(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.locator(`[data-row-task="${id}"]`).click();
  await expect(page.locator('.task-page .thread-plan')).toBeVisible();
  await expect(page.locator('.task-page .handover button.link-btn')).toBeVisible();
  let cut = 0; let wrapped = 0;
  await forAll((d) => ({ plan: `单${d.text(PIECES, 8)}`, title: `题${d.text(PIECES, 6)}`, reason: `因${d.text(PIECES, 14)}`, width: d.int(800, 1500), ws: d.int(300, 720) }), async (c) => {
    await widen(page, c.width, c.ws);
    const seen = await page.locator('.task-page').evaluate((root, v) => {
      const q = (s: string) => root.querySelector(s) as HTMLElement;
      q('.thread-plan-title').textContent = v.plan; q('.thread-title-text').textContent = v.title;
      const why = q('.handover button.link-btn'); why.textContent = `codex 未完成（${v.reason}）`;
      const head = q('.thread-head'); const h = head.getBoundingClientRect();
      const parts = [q('.thread-heading'), ...head.querySelectorAll<HTMLElement>('.icon-btn')].map(e => e.getBoundingClientRect());
      const bad: string[] = [];
      parts.forEach((a, i) => parts.slice(i + 1).forEach((b, j) => { if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) bad.push(`头里第 ${i} 和 ${i + j + 1} 块相压`); }));
      const column = parts[0] as DOMRect;
      for (const e of [q('.thread-title'), q('.thread-plan'), q('.thread-plan-step')]) {
        const r = e.getBoundingClientRect();
        if (r.left < column.left - 0.5 || r.right > column.right + 0.5 || r.top < h.top - 0.5 || r.bottom > h.bottom + 0.5) bad.push(`${e.className} 出框`);
      }
      for (const r of parts) if (r.left < h.left - 0.5 || r.right > h.right + 0.5) bad.push('钮出了头');
      const row = q('.handover').getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(why);
      const box = why.getBoundingClientRect(); const rects = [...range.getClientRects()];
      if (rects.some(r => r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1)) bad.push('原因被裁');
      if (box.left < row.left - 0.5 || box.right > row.right + 0.5 || box.top < row.top - 0.5 || box.bottom > row.bottom + 0.5) bad.push('原因出框');
      const title = q('.thread-plan-title');
      return { bad, cut: title.scrollWidth > title.clientWidth, lines: new Set(rects.map(r => Math.round(r.top))).size };
    }, c);
    expect(seen.bad).toEqual([]);
    if (seen.cut) cut++;
    if (seen.lines > 1) wrapped++;
  }, { runs: 25 });
  expect(cut).toBeGreaterThanOrEqual(5);
  expect(wrapped).toBeGreaterThanOrEqual(8);
});

test('任务菜单在哪儿点开、窗口多大、几项，弹完整个都在窗口里', async ({ page, yuan }) => {
  seedPlanTask(yuan);
  const done = seedDoneTask(yuan, '做完的', []);
  await yuan.open(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.locator('#workspace .ws-tabs').getByRole('button', { name: '全部', exact: true }).click();
  await expect(page.locator('#workspace section[data-group] > h3 button[aria-expanded="false"]').first()).toBeVisible();
  for (const closed of await page.locator('#workspace section[data-group] > h3 button[aria-expanded="false"]').all()) await closed.click();
  for (const closed of await page.locator('#workspace [data-fold="settled"][aria-expanded="false"]').all()) await closed.click();
  await expect(page.locator(`[data-panel-item="task:${done}"]`).first()).toBeAttached();
  const rows = await page.locator('#workspace [data-panel-item]').evaluateAll(all => [...new Set(all.map(e => (e as HTMLElement).dataset.panelItem as string))]);
  expect(rows.length, rows.join()).toBeGreaterThanOrEqual(2);
  const sizes = new Set<number>(); let pushed = 0;
  await forAll((d) => {
    const width = d.int(800, 1400); const height = d.int(420, 800);
    const near = (max: number) => d.pick([1, max - 1, max - d.int(1, 120), d.int(0, max)]);
    return { width, height, x: near(width), y: near(height), row: d.pick(rows) };
  }, async ({ width, height, x, y, row }) => {
    const menu = page.getByRole('menu', { name: '任务操作' });
    // 收缩时重放：上一个例子红了菜单还开着，不关掉就没有弹出动画了。
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.setViewportSize({ width, height });
    await settle(page);
    await page.locator(`[data-panel-item="${row}"]`).first().evaluate((el, at) => { el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y })); }, { x, y });
    await expect(menu).toBeVisible();
    await settle(page);
    const box = present(await menu.boundingBox());
    expect([box.x >= 0, box.y >= 0, box.x + box.width <= width + 0.5, box.y + box.height <= height + 0.5], JSON.stringify(box)).toEqual([true, true, true, true]);
    sizes.add(await menu.getByRole('menuitem').count());
    if (x + box.width > width || y + box.height > height) pushed++;
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }, { runs: 30 });
  expect(sizes.size).toBeGreaterThanOrEqual(2);
  expect(pushed).toBeGreaterThanOrEqual(10);
});

test('日程跑过几次、右栏多窄、字多大，运行行里的钮整个都在右栏里', async ({ page, yuan }) => {
  const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
  const made = [0, 1, 3, 5, 7].map(count => {
    const s = createSchedule(yuan.ledger, { name: `跑${count}次`, kind: 'cron', cron: '0 9 * * 1', at: null, prompt: '看一眼', next_at: soon }, new Date());
    for (let i = 0; i < count; i++) yuan.ledger.db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,status) VALUES (?,?,?,?)").run(`${s.id}-${i}`, s.id, new Date(Date.now() - (i + 1) * 86400_000).toISOString(), ['sent', 'silent', 'failed', 'skipped'][i % 4]);
    return { id: s.id, count };
  });
  await yuan.open(page);
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.locator('#workspace .ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
  let wrapped = 0;
  for (const { id, count } of made) {
    await page.locator(`button.ws-row[data-schedule="${id}"]`).click();
    await expect(page.locator('.sched-detail .run')).toHaveCount(count);
    await forAll((d) => ({ width: d.int(800, 1500), ws: d.int(240, 520), font: d.pick([1, 1.25, 1.5]) }), async ({ width, ws, font }) => {
      await widen(page, width, ws);
      const seen = await page.locator('.sched-detail').evaluate((root, zoom) => {
        const row = root.querySelector('.runs-row') as HTMLElement;
        const run = row.querySelector(':scope > .btn') as HTMLElement;
        run.style.fontSize = `calc(${zoom} * 14px)`;
        const pane = (document.querySelector('#workspace') as HTMLElement).getBoundingClientRect();
        const list = row.firstElementChild as HTMLElement;
        const out = [...row.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.left < pane.left - 0.5 || r.right > Math.min(pane.right, innerWidth) + 0.5; }).length;
        return { out, wrapped: run.getBoundingClientRect().top >= list.getBoundingClientRect().bottom - 0.5 };
      }, font);
      expect(seen.out, `${count} 次`).toBe(0);
      if (seen.wrapped) wrapped++;
    }, { runs: 8 });
    await page.getByRole('button', { name: '返回定时', exact: true }).click();
    await expect(page.locator('.sched-detail')).toHaveCount(0);
  }
  expect(wrapped).toBeGreaterThanOrEqual(3);
});

test('文件预览多长、滚到哪，上下都是渐隐；停在头尾时首末行不在渐隐里', async ({ page, yuan }) => {
  const body = (ext: string, lines: number) => Array.from({ length: lines }, (_, i) => ext === 'json' ? `"k${i}",` : `第 ${i} 行的内容\n`).join(ext === 'json' ? '\n' : '\n');
  const files = (['md', 'txt', 'json'] as const).flatMap(ext => [1, 40, 160].map(lines => [`f-${ext}-${lines}`, `${ext}${lines}.${ext}`, body(ext, lines)] as const));
  const id = seedDoneTask(yuan, '文件', files, files.map(f => f[1]));
  await yuan.open(page);
  await openTaskDetail(page, id);
  let checked = 0; let scrolled = 0;
  for (const [, name] of files) {
    const card = page.locator('.task-page').getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }).first();
    if (!await card.count()) continue;
    await card.click();
    const scroll = page.locator('.file-preview .preview-scroll');
    await expect(scroll).toHaveAttribute('data-kind', /.+/);
    await expect(scroll).toContainText(/第 0 行|k0/);
    await forAll((d) => ({ height: d.int(420, 900), at: d.pick([0, 1, d.int(0, 1000) / 1000]) }), async ({ height, at }) => {
      await page.setViewportSize({ width: 1280, height });
      await settle(page);
      const seen = await scroll.evaluate((el, where) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * where;
        const mask = getComputedStyle(el).maskImage;
        const stops = /linear-gradient\(rgba\(0, 0, 0, 0\)(?: 0px)?, rgb\(0, 0, 0\) ([\d.]+)px, rgb\(0, 0, 0\) calc\(100% - ([\d.]+)px\), rgba\(0, 0, 0, 0\)(?: 100%)?\)/.exec(mask);
        const box = el.getBoundingClientRect();
        const range = document.createRange(); const rects: DOMRect[] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.trim()) { range.selectNodeContents(n); rects.push(...range.getClientRects()); }
        return { mask, top: Number(stops?.[1] ?? 0), bottom: Number(stops?.[2] ?? 0), first: Math.min(...rects.map(r => r.top)) - box.top, last: box.bottom - Math.max(...rects.map(r => r.bottom)), long: el.scrollHeight > el.clientHeight + 1 };
      }, at);
      expect(seen.top, seen.mask).toBeGreaterThan(0);
      expect(seen.bottom, seen.mask).toBeGreaterThan(0);
      if (at === 0) expect(seen.first).toBeGreaterThanOrEqual(seen.top - 0.5);
      if (at === 1 && seen.long) expect(seen.last).toBeGreaterThanOrEqual(seen.bottom - 0.5);
      checked++; if (seen.long) scrolled++;
    }, { runs: 4 });
    await page.getByRole('button', { name: /^返回/ }).first().click();
    await expect(page.locator('.file-preview')).toHaveCount(0);
  }
  expect(checked).toBeGreaterThanOrEqual(24);
  expect(scrolled).toBeGreaterThanOrEqual(8);
});
