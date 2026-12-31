// 元的中途汇报：事情过去了的折成一行，还作数的是气泡。
// 前几条拦接口摆场面；最后一条走真账本，验 core 给的 report_about 和看板接得上。
import type { Page } from '@playwright/test';
import { test, expect, type Yuan } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';

type M = Record<string, unknown> & { event_id: string; occurred_at: string };
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const base = (n: number, text: string, min: number) => ({ schema_version: 1, event_id: `mid-${n}`, text, device_seq: 100000 + n, occurred_at: at(min), thread_id: 'thr-main' });
const say = (n: number, text: string, about: string[], min: number, kind: 'progress' | 'waiting' = 'waiting'): M => ({ ...base(n, text, min), type: 'assistant_message', actor: 'yuan', turn_id: `turn-mid-${n}`, report_about: about.map(id => ({ id, kind })) });
const mine = (n: number, text: string, min: number): M => ({ ...base(n, text, min), type: 'user_message', actor: 'banz', channel: 'web' });
const QUESTION = '「回归检查」的工人有问题在等你回话：**旧接口** 的错误码 401 要不要保留？';
const five = (id: string) => [
  say(1, '「回归检查」正在跑，还没完。', [id], 95),
  say(2, QUESTION, [id], 60),
  say(3, '「回归检查」的工人有问题在等你回话。', [id], 25),
  say(4, '「回归检查」的工人还在等你。', [id], 24),
  say(5, '「回归检查」正在跑，目前不用你处理什么。', [id], 8),
];

/** 账本里摆一张在跑的票，工人不起；waiting 是停住等主人（任务面板「待处理」）。要在打开看板之前摆。 */
function seed(yuan: Yuan, title: string, waiting = false): string {
  const ticket = yuan.tickets.dispatch(`past-e2e-${title.slice(0, 12)}`, { title, goal: '本地替身验收', repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  const assignment = present(yuan.tickets.latest(ticket.id));
  yuan.tickets.setState(ticket.id, 'running', null);
  yuan.tickets.transition(assignment.id, 'starting'); yuan.tickets.transition(assignment.id, 'running');
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(ticket.id);
  if (waiting) {
    yuan.tickets.transition(assignment.id, 'completed'); yuan.tickets.setState(ticket.id, 'waiting_user', null);
    // 先记成说过了：core 自己那句汇报不掺进摆好的场面。
    yuan.ledger.db.prepare("INSERT INTO report_facts(op_id,ticket_id,category,at,reported_at) VALUES(?,?,'blocked',0,0)").run(`ticket:${ticket.id}:${assignment.id}:waiting_user:null`, ticket.id);
  }
  return ticket.id;
}
/** 这张票的工人问了一句，等主人答：输入框上方出卡。 */
function ask(yuan: Yuan, id: string, question: string, options: string[], min: number) {
  const assignment = present(yuan.tickets.latest(id));
  // 样例里另有要批的，急的排前面：先收走，卡上才轮到这一问。
  yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  yuan.ledger.db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES('dlg-e2e','question:e2e',?,?,?,'escalated',?)").run(id, assignment.id, question, at(min));
  yuan.ledger.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('question:dlg-e2e','question','dlg-e2e',?,'open',?)").run(JSON.stringify({ question, options }), at(min));
}
/** 在真 core 的消息回应后面添几句话；返回的数组随改随生效（刷新或重连后）。 */
async function rig(page: Page, messages: M[]): Promise<{ messages: M[] }> {
  const scene = { messages };
  // bootstrap 里带着第一屏的消息，回空的，看板才会去拉 /api/messages。
  await page.route(/\/api\/bootstrap/, route => route.fulfill({ json: {} }));
  await page.route(/\/api\/messages(\?.*)?$/, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const query = new URL(route.request().url()).searchParams;
    const response = await route.fetch(); const body = await response.json() as { messages: M[] };
    if (!query.has('before') && !query.has('around')) body.messages.push(...scene.messages);
    await route.fulfill({ response, json: body });
  });
  return scene;
}
async function reload(page: Page) {
  await page.reload();
  await expect(page.getByRole('log', { name: '对话' }).locator('.msg, .past').first()).toBeVisible();
}
const past = (page: Page) => page.locator('.past');
const line = (page: Page) => page.locator('.past .steps-line');
const item = (page: Page, n: number) => page.locator(`li#message-mid-${n}`);
const bubble = (page: Page, n: number) => page.locator(`article#message-mid-${n}`);
/** 浏览器那头的几点几分。 */
const clock = (page: Page, iso: string) => page.evaluate(v => { const d = new Date(v); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }, iso);

test('五连汇报只剩一行；键盘回车展开看到原话和时间，再回车收起', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查');
  await yuan.open(page);
  const { messages } = await rig(page, five(id));
  await reload(page);

  await expect(past(page)).toHaveCount(1);
  await expect(line(page)).toHaveText('回归检查·5 条进展');
  await expect(line(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('article[id^="message-mid-"]')).toHaveCount(0);
  // 收着的那几句被裁到零高、点不着读不到。
  await expect(past(page).locator('.fold')).toHaveAttribute('inert', '');
  await expect(item(page, 2)).not.toBeInViewport();

  await line(page).focus();
  await page.keyboard.press('Enter');
  await expect(line(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(past(page).locator('.past-item')).toHaveCount(5);
  for (const [n, m] of messages.entries()) {
    const row = item(page, n + 1);
    await expect(row).toBeVisible();
    await expect(row.locator('[data-message-text]')).toHaveText(String(m.text).replaceAll('**', ''));
    // 跨过零点时第一句和后面的不在一天，后面的会带日期。
    await expect(row.locator('time')).toContainText(await clock(page, m.occurred_at));
  }

  await page.keyboard.press('Enter');
  await expect(line(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(past(page).locator('.fold')).toHaveAttribute('inert', '');
  await expect(item(page, 2)).not.toBeInViewport();
});

test('还在等主人：最后那句是气泡、挂票签，点了进任务；前面的折着', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查', true);
  await yuan.open(page);
  await rig(page, five(id).slice(0, 3));
  await reload(page);

  await expect(bubble(page, 3)).toBeVisible();
  await expect(line(page)).toHaveText('回归检查·2 条进展');
  const tag = bubble(page, 3).locator('.msg-ticket');
  await expect(tag).toContainText('回归检查');
  await tag.click();
  await expect(page.locator(`[data-task-detail="${id}"]`)).toBeVisible();
});

test('还作数的那句问了什么，气泡里直接看得到', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查', true);
  await yuan.open(page);
  await rig(page, five(id).slice(0, 2));
  await reload(page);

  const words = bubble(page, 2).locator('.msg-row [data-message-text]');
  await expect(words).toBeVisible();
  await expect(words).toContainText('旧接口 的错误码 401 要不要保留？');
});

test('五连进展只留最新一句；点在前面的表情展开还在；票一结束这句也折进去', async ({ page, yuan }) => {
  const id = seed(yuan, '会员中心');
  await yuan.open(page);
  const step = (n: number) => say(n, `1 个任务：会员中心 在执行；刚做完「第${n}步」（${n}/6）。`, [id], 90 - n * 10, 'progress');
  await rig(page, [1, 2, 3, 4, 5].map(n => n === 2 ? { ...step(n), reactions: ['👍'] } : step(n)));
  await reload(page);

  await expect(page.locator('article[id^="message-mid-"]')).toHaveCount(1);
  // 做到哪、几分之几留在气泡里；任务名挂在上面，正文不再说。
  await expect(bubble(page, 5).locator('[data-message-text]')).toHaveText('刚做完「第5步」（5/6）。');
  await expect(line(page)).toHaveText('会员中心·4 条进展');
  await line(page).click();
  await expect(item(page, 2).locator('[data-message-text]')).toHaveText('会员中心 刚做完「第2步」（2/6）。');
  await expect(item(page, 2).getByRole('img', { name: '你的回应 👍' })).toBeVisible();

  yuan.tickets.setState(id, 'ended', 'cancelled');
  await reload(page);
  await expect(page.locator('article[id^="message-mid-"]')).toHaveCount(0);
  await expect(line(page)).toHaveText('会员中心·5 条进展');
});

test('在等主人的汇报：气泡上面挂了任务名就不再说一遍，左栏、搜索、复制、引用带名字', async ({ page, context, yuan }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const id = seed(yuan, '下载页', true);
  await yuan.open(page);
  const raw = '1 个任务：下载页 工人在问你问题，等你回答；问的是：顶栏没有下载入口，要不要改？\n[[改]] [[保持原样]]';
  const asked = '工人在问：顶栏没有下载入口，要不要改？';
  const said = `下载页 ${asked}`;
  await rig(page, [say(1, raw, [id], 2)]);
  // 搜索走真接口读归档，这句只拦在消息接口上：搜索另外照原文回。
  await page.route(/\/api\/messages\/search/, route => route.fulfill({ json: { hits: [{ event_id: 'mid-1', conv: 'main', conv_title: '元', actor: 'yuan', at: at(2), snippet: raw.split('\n')[0] }] } }));
  await reload(page);

  await expect(bubble(page, 1).locator('.msg-ticket')).toContainText('下载页');
  await expect(bubble(page, 1).locator('[data-message-text]')).toHaveText(asked);
  await expect(page.locator('.side-yuan .side-row-sub')).toHaveText(said);

  await bubble(page, 1).click({ button: 'right', position: { x: 8, y: 8 } });
  await page.getByRole('menuitem', { name: '复制' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(said);
  await page.keyboard.press('Escape');
  await bubble(page, 1).hover();
  await bubble(page, 1).getByRole('button', { name: '回复' }).click();
  await expect(page.locator('.composer')).toContainText(said);

  await page.locator('#side-search').fill('下载');
  const hit = page.locator('.side-msg-text');
  await expect(hit).toHaveText(`元：${said}`);
  expect(await hit.innerText()).not.toMatch(/1 个任务|\[\[/);
});

test('卡里正问着的，气泡只说有这回事；引用还是原话；卡收了原话和选法都回来，眼前那行不动', async ({ page, yuan }) => {
  const id = seed(yuan, '下载页', true);
  const question = `顶栏没有下载入口，要不要改？${'改的话手机端也会多一行。'.repeat(12)}`;
  ask(yuan, id, question, ['改', '保持原样'], 40);
  await yuan.open(page);
  const scene = await rig(page, [say(1, `1 个任务：下载页 工人在问你问题，等你回答；问的是：${question}\n[[改]] [[保持原样]]`, [id], 39)]);
  await reload(page);

  const card = page.locator('.waiting-card');
  const words = bubble(page, 1).locator('[data-message-text]');
  const picks = bubble(page, 1).getByRole('group', { name: '选一个回' });
  await expect(card).toContainText('顶栏没有下载入口');
  await expect(words).toHaveText('工人在问你问题，等你回答。');
  await expect(picks).toHaveCount(0);
  await expect(card.getByRole('button', { name: '保持原样' })).toBeVisible();
  await bubble(page, 1).hover();
  await bubble(page, 1).getByRole('button', { name: '回复' }).click();
  await expect(page.locator('.composer')).toContainText('下载页 工人在问：顶栏没有下载入口');
  await page.getByRole('button', { name: '取消回复' }).click();

  await card.getByRole('button', { name: '暂时收起' }).click();
  await expect(words).toContainText('工人在问：顶栏没有下载入口，要不要改？');
  await expect(picks.getByRole('button')).toHaveText(['改', '保持原样']);

  // 后面又聊了很多，气泡在眼前这屏的上面、也没贴着底：卡一收气泡变高，眼前那行不动。Mac 壳没有滚动锚定，这里关掉它。
  scene.messages = [...scene.messages, ...Array.from({ length: 16 }, (_, n) => mine(20 + n, `第 ${n + 1} 句\n还有一行\n再来一行`, 30 - n))];
  await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith('yuan.waiting-dismissed')) localStorage.removeItem(key); });
  await reload(page);
  await page.addStyleTag({ content: '.chat-log { overflow-anchor: none !important; }' });
  await expect(words).toHaveText('工人在问你问题，等你回答。');
  const log = page.getByRole('log', { name: '对话' });
  await log.hover();
  // 翻得比那张卡高：卡收了对话框变高，离底太近会被夹到底。
  await page.mouse.wheel(0, -500);
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await expect(bubble(page, 1)).not.toBeInViewport();
  const line = page.locator('#message-mid-30');
  const top = () => line.evaluate(e => Math.round(e.getBoundingClientRect().top));
  await expect.poll(async () => { const a = await top(); await page.waitForTimeout(100); return await top() - a; }).toBe(0);
  const [before, height] = [await top(), await log.evaluate(e => e.firstElementChild?.scrollHeight ?? 0)];
  await card.getByRole('button', { name: '暂时收起' }).click();
  await expect(words).toContainText('要不要改？');
  expect(await log.evaluate(e => e.firstElementChild?.scrollHeight ?? 0)).toBeGreaterThan(height + 40);
  // 摆回去在下一次画之前；量得太早会量到还没画出来的那一拍。
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThanOrEqual(1);
});

test('点引用跳到折着的一句：展开，焦点落在那句上', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查');
  await yuan.open(page);
  await rig(page, [...five(id), { ...mine(30, '> 「回归检查」的工人有问题在等你回话\n\n保留', 3), reply_to: 'mid-2' }]);
  await reload(page);

  await expect(line(page)).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#message-mid-30').getByRole('button', { name: /工人有问题在等你回话/ }).click();
  await expect(line(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(item(page, 2)).toBeFocused();
  await expect(item(page, 2)).toBeInViewport();
});

test('展开着又来一条：条数加一，不合上', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查');
  await yuan.open(page);
  const scene = await rig(page, five(id));
  await reload(page);
  await line(page).click();
  await expect(line(page)).toHaveAttribute('aria-expanded', 'true');

  scene.messages = [...scene.messages, say(6, '「回归检查」又往前走了一步。', [id], 1)];
  // 断一下线，重连后看板重拉消息。
  yuan.proxy.cut(); await page.waitForTimeout(500); yuan.proxy.restore();
  await expect(line(page)).toHaveText('回归检查·6 条进展', { timeout: 30_000 });
  await expect(line(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(item(page, 6)).toBeVisible();
});

test('375 宽：长票名收起、展开、带气泡票签都不横向溢出，条数看得全', async ({ page, yuan }) => {
  const long = '把元的官网部署到 Cloudflare Pages 并绑定两个域名，再把旧站点的跳转全部核对一遍';
  const id = seed(yuan, long); const other = seed(yuan, `再查一遍：${long}`, true);
  await yuan.open(page);
  await rig(page, [...five(id), say(6, `还有一句很长的地址 https://example.com/${'a'.repeat(120)}`, [id], 6), mine(7, '好', 5), say(8, '另一件在等你。', [other], 4)]);
  // 窄屏上任务面板盖着对话：宽屏时先收起再缩。
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.setViewportSize({ width: 375, height: 812 });
  await reload(page);
  const fits = () => page.evaluate(() => {
    const log = document.querySelector('.chat-log') as HTMLElement;
    return document.documentElement.scrollWidth <= innerWidth && log.scrollWidth <= log.clientWidth
      && [...log.querySelectorAll('.past .steps-line, .past-count, .past-item, .msg-ticket')].every(e => e.getBoundingClientRect().right <= innerWidth);
  });

  await expect(past(page).locator('.past-count')).toHaveText('6 条进展');
  await expect(bubble(page, 8).locator('.msg-ticket')).toBeVisible();
  expect(await fits()).toBe(true);
  await line(page).click();
  await expect(item(page, 6)).toBeVisible();
  await expect.poll(fits).toBe(true);
});

test('做完的汇报照旧是气泡，不折', async ({ page, yuan }) => {
  const id = seed(yuan, '回归检查');
  await yuan.open(page);
  const done = { ...say(9, '「回归检查」做完了，27 项全过。', [], 2), report_about: undefined };
  await rig(page, [...five(id).slice(0, 2), { ...done, report_tickets: [{ id, title: '回归检查', state: 'awaiting' }] } as M]);
  await reload(page);

  await expect(bubble(page, 9)).toBeVisible();
  await expect(bubble(page, 9).locator('.msg-ticket')).toContainText('回归检查');
  await expect(line(page)).toHaveText('回归检查·2 条进展');
  await expect(item(page, 9)).toHaveCount(0);
});

test('真账本：core 给中途汇报带 report_about，看板先画气泡，票结束后折起来', async ({ page, yuan }) => {
  await yuan.open(page);
  // 账本里停住一张票，汇报由 core 自己出，消息接口一点不拦。
  const ticket = yuan.tickets.dispatch('past-e2e-real', { title: '真账本任务', goal: '本地替身验收', repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  const assignment = present(yuan.tickets.latest(ticket.id));
  yuan.tickets.setState(ticket.id, 'running', null);
  for (const status of ['starting', 'running', 'completed'] as const) yuan.tickets.transition(assignment.id, status);
  yuan.tickets.setState(ticket.id, 'waiting_user', null);
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(ticket.id);

  const served = () => page.evaluate(async () => {
    const body = await (await fetch('/api/messages')).json() as { messages: { actor: string; text: string; report_about?: { id: string; kind: string }[] }[] };
    return body.messages.filter(m => m.actor === 'yuan' && m.text.includes('真账本任务')).map(m => m.report_about ?? null);
  });
  await expect.poll(served, { timeout: 30_000 }).toEqual([[{ id: ticket.id, kind: 'waiting' }]]);
  // 票是绕过 core 的接口摆进账本的，看板收不到任务事件，刷新取。
  await page.reload();
  const mid = page.locator('article[data-message-id]').filter({ hasText: '真账本任务' }).filter({ has: page.locator('.msg-ticket') });
  await expect(mid.locator('.msg-ticket')).toContainText('真账本任务');
  await expect(past(page)).toHaveCount(0);
  const said = await mid.locator('[data-message-text]').innerText();

  yuan.tickets.setState(ticket.id, 'ended', 'cancelled');
  // 结束那一句不带 report_about。
  await expect.poll(served, { timeout: 30_000 }).toEqual([[{ id: ticket.id, kind: 'waiting' }], null]);
  await page.reload();
  await expect(line(page)).toHaveText('真账本任务·1 条进展');
  await line(page).click();
  await expect(past(page).locator('.past-item [data-message-text]')).toHaveText(`真账本任务 ${said}`);
});
