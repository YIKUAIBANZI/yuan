import type { Locator, Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { createSchedule } from '../../core/src/scheduler/store.ts';
import { yuanCommand } from '../../core/src/command.ts';
import { soulText } from '../../core/src/soul.ts';
import { UNCONFIRMED } from '../src/settings/use-settings.ts';
import { SECTION_LABELS, closeSettings, openConfig, back, openSettings, shotTo, visibleText, TICKET, STATUS_EN } from './shared.ts';

// v1 界面验收（U1–U6）：每条结尾拍日夜一对，进 ~/yuan-v1/ui/，Banz 点验收前不清。
const SHOTS = join(homedir(), 'yuan-v1', 'ui');
const shot = (page: Page, name: string) => shotTo(SHOTS, page, name);
const clean = async (page: Page) => {
  const text = await visibleText(page);
  expect(text).not.toMatch(TICKET);
  expect(text).not.toMatch(STATUS_EN);
};
// 右栏：顶栏两个钮切面板（点开着的会收起，所以先看 aria-pressed），任务面板里再选 今天/全部/定时。
const panel = async (page: Page, name: '任务' | '元的资料') => {
  const toggle = name === '元的资料' ? page.locator('button.who-main') : page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
};
const tasks = async (page: Page, scope: '今天' | '全部' | '定时' = '今天') => {
  await panel(page, '任务');
  await page.locator('#workspace .ws-tabs').getByRole('button', { name: scope, exact: true }).click();
};
const profile = async (page: Page, entry?: 'memory') => {
  await panel(page, '元的资料');
  await openConfig(page);
  if (entry) await page.locator(`#workspace [data-page=${entry}]`).click();
};
const reply = (yuan: Yuan, text: string) => yuan.llm.plan.push({ text });

/** 一个不回话的本地网页，让 web_fetch 停在半路；release 以后才回。 */
async function slowPage() {
  const waiting: ServerResponse[] = [];
  const finish = (res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/plain' }).end('hello');
  const server = createServer((_, res) => { waiting.push(res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('本地网页没起来');
  return {
    url: `http://127.0.0.1:${address.port}/slow-page`,
    release: () => { for (const res of waiting.splice(0)) finish(res); },
    close: () => { for (const res of waiting.splice(0)) finish(res); server.close(); },
  };
}

async function connectChannel(yuan: Yuan, id: 'telegram' | 'weixin' | 'whatsapp' | 'feishu', owner: string) {
  yuan.channels[id].bindOwner(owner);
  yuan.channels[id].setState({ state: 'connected' });
}

test('U1 对话：渠道标记、步骤行两层展开、文件卡的访达钮', async ({ page, yuan }) => {
  const slow = await slowPage();
  try {
    await connectChannel(yuan, 'telegram', '@banz');
    writeFileSync(join(yuan.data, 'workspace', '报告.md'), '# 报告\n\n一点内容。\n');
    await yuan.open(page);

    // 看板里敲的：没有渠道标记。
    reply(yuan, '看板这句收到了');
    await yuan.send(page, '看板里敲的一句');
    const typed = page.locator('article.msg-banz').filter({ hasText: '看板里敲的一句' });
    await expect(typed).toBeVisible({ timeout: 15000 });
    await expect(page.locator('article.msg-yuan').filter({ hasText: '看板这句收到了' })).toBeVisible({ timeout: 15000 });
    await expect(typed.locator('.channel-mark')).toHaveCount(0);

    // 渠道来的：主人那条左下有来源标记，元的回话左侧有发往标记。
    reply(yuan, '渠道这句也收到了');
    await yuan.channels.telegram.say('渠道来的一句');
    const incoming = page.locator('article.msg-banz').filter({ hasText: '渠道来的一句' });
    await expect(incoming.locator('.channel-mark[data-dir=from]')).toBeVisible({ timeout: 15000 });
    await expect(incoming.locator('.channel-mark')).toHaveAttribute('aria-label', '从Telegram来');
    const answered = page.locator('article.msg-yuan').filter({ hasText: '渠道这句也收到了' });
    await expect(answered.locator('.channel-mark[data-dir=to]')).toBeVisible({ timeout: 15000 });

    // 工具还没回：步骤行显示进度；回来以后全灰。
    yuan.llm.plan.push({ toolCalls: [{ name: 'web_fetch', arguments: { url: slow.url } }] }, { text: '页面读完了' });
    await yuan.send(page, '读一下那个网页');
    const running = page.locator('.steps[data-running]');
    await expect(running).toBeVisible({ timeout: 20000 });
    await expect(running.locator('.steps-line')).toContainText('正在读取网页');
    await clean(page);
    await running.scrollIntoViewIfNeeded();
    await shot(page, 'U1-进行中');
    slow.release();
    await expect(page.locator('article.msg-yuan').filter({ hasText: '页面读完了' })).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.steps[data-running]')).toHaveCount(0);
    const steps = page.locator('.steps').last();
    for (const status of await steps.locator('li.step').evaluateAll(items => items.map(item => item.getAttribute('data-status')))) expect(status).not.toBe('failed');

    // 两层展开：步骤行 → 某一步的细节。
    await steps.locator('.steps-line').click();
    await expect(steps.locator('.steps-line')).toHaveAttribute('aria-expanded', 'true');
    const row = steps.locator('.step-row:not([disabled])').first();
    await row.click();
    await expect(steps.locator('.step-detail').first()).toBeVisible();

    // 文件卡：悬停出访达钮。
    yuan.llm.plan.push({ toolCalls: [{ name: 'send_file', arguments: { path: join(yuan.data, 'workspace', '报告.md') } }] }, { text: '报告发给你了' });
    await yuan.send(page, '把报告发我');
    const card = page.locator('.file-card').filter({ hasText: '报告.md' }).last();
    await expect(card).toBeVisible({ timeout: 20000 });
    await card.scrollIntoViewIfNeeded();
    await card.hover();
    const reveal = card.getByRole('button', { name: '在访达中显示' });
    await expect(reveal).toBeVisible();
    await expect.poll(() => reveal.evaluate(el => getComputedStyle(el).opacity)).toBe('1');
    await clean(page);
    await shot(page, 'U1');
  } finally { slow.close(); }
});

test('U2 日程：按是谁的分组，关着的排最后，左边对齐，改提示词保存中→已保存且落盘', async ({ page, yuan }) => {
  const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
  createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon, prompt: '提醒我交电费', next_at: soon }, new Date());
  yuan.ledger.db.prepare("UPDATE schedules SET enabled=0, next_at=NULL WHERE id='sch-evening'").run();
  await yuan.open(page);
  await tasks(page, '定时');

  const groups = page.locator('.ws-groups[aria-label=日程] section.ws-group');
  await expect(groups).toHaveCount(2);
  expect(await groups.evaluateAll(items => items.map(item => item.getAttribute('data-group')))).toEqual(['mine', 'yuan']);
  expect(await groups.evaluateAll(items => items.map(item => item.getAttribute('aria-label')))).toEqual(['我的安排', '内置']);
  expect(new Set(await groups.locator('.ws-group-title').evaluateAll(items => items.map(item => item.getBoundingClientRect().left))).size).toBe(1);
  await expect(page.locator('button.ws-row[data-schedule=sch-morning] .ws-row-sub')).not.toHaveText('');
  await expect(page.locator('section[data-group=yuan] [data-schedule]').last()).toHaveAttribute('data-schedule', 'sch-evening');
  await expect(page.locator('button.ws-row[data-schedule=sch-evening] .ws-row-sub')).toHaveText('已关闭');
  await expect(page.locator('section[data-group=mine] .ws-row')).toContainText('交电费');
  await expect(page.locator('section[data-group=mine] .ws-row-sub')).not.toHaveText('');

  await clean(page);
  await shot(page, 'U2-列表');

  // 保存要拖慢一点，否则「保存中」一闪而过。
  await page.route('**/api/schedules/*', async route => {
    if (route.request().method() === 'PATCH') await new Promise(resolve => setTimeout(resolve, 700));
    await route.continue();
  });
  await page.locator('button.ws-row[data-schedule=sch-morning]').click();
  const detail = page.locator('section.sched-detail');
  await expect(detail).toBeVisible();
  const prompt = detail.getByRole('textbox', { name: '提示词' });
  const state = detail.locator('.save-state[aria-label=保存状态]');
  await prompt.fill('晨报改成只说三件最要紧的事');
  await expect(state).toHaveAttribute('data-status', 'saving', { timeout: 5000 });
  await expect(state).toHaveText('保存中');
  await expect(state).toHaveAttribute('data-status', 'saved', { timeout: 10000 });
  await expect(state).toHaveText('已保存');
  const stored = yuan.ledger.db.prepare("SELECT prompt FROM schedules WHERE id='sch-morning'").get() as { prompt: string };
  expect(stored.prompt).toBe('晨报改成只说三件最要紧的事');

  await clean(page);
  await shot(page, 'U2');
});

test('U3 设置·渠道：四个渠道行有状态词和动作词；详情三态——6 位码、二维码、已连接带账号和断开', async ({ page, yuan }) => {
  yuan.channels.feishu.bindOwner('飞书主人');
  yuan.channels.feishu.setState({ state: 'connected' });
  yuan.channels.telegram.setState({ state: 'connected' }); // 没绑主人：等绑定
  yuan.channels.weixin.setState({ state: 'needs_scan', qr: 'yuan-e2e-qr-payload' });
  await yuan.open(page);
  await openSettings(page, 'channels');

  const rows = page.locator('#settings li.entry[data-channel]');
  await expect(rows).toHaveCount(4);
  expect(await rows.evaluateAll(items => items.map(item => item.getAttribute('data-channel')))).toEqual(['feishu', 'telegram', 'whatsapp', 'weixin']);
  const row = (id: string) => page.locator(`#settings li.entry[data-channel=${id}]`);
  // 连着的右边只是进去的箭头，没有动作钮。
  const expected: [string, string, string | null][] = [['feishu', '已连接', null], ['telegram', '待绑定', '绑定'], ['whatsapp', '未登录', '扫码登录'], ['weixin', '待扫码', '扫码']];
  for (const [id, status, action] of expected) {
    await expect(row(id).locator('.entry-line')).toHaveText(status);
    if (action) await expect(row(id).locator('button.entry-act')).toHaveText(action);
    else await expect(row(id).locator('button.entry-act')).toHaveCount(0);
  }
  await clean(page);
  await shot(page, 'U3-列表');

  const open = (id: string) => row(id).locator('button.entry-open').click();
  const detail = (id: string) => page.locator(`#settings section[data-channel-page=${id}]`);
  // 等绑定：6 位码。
  await open('telegram');
  const code = detail('telegram').locator('p.ch-code[aria-label=绑定码]');
  await expect(code).toBeVisible();
  await expect(code).toHaveText(/^\d{3}\s*\d{3}$/);
  await expect(page.getByRole('button', { name: '复制', exact: true })).toBeVisible();
  await shot(page, 'U3-绑定码');
  await back(page, '渠道').click();

  // 等扫码：二维码。
  await open('weixin');
  await expect(detail('weixin').locator('.ch-qr[role=img][aria-label=登录二维码]')).toBeVisible();
  await shot(page, 'U3-二维码');
  await back(page, '渠道').click();

  // 已连接：账号和「断开连接」。
  await open('feishu');
  await expect(detail('feishu').getByRole('region', { name: '绑定账号' })).toContainText('飞书主人');
  await expect(detail('feishu').getByRole('button', { name: '断开连接', exact: true })).toBeVisible();
  await clean(page);
  await shot(page, 'U3');
});

/** 打开某个渠道在设置里的那一页。 */
async function channelDetail(page: Page, id: 'telegram' | 'feishu' | 'weixin') {
  await openSettings(page, 'channels');
  await page.locator(`#settings li.entry[data-channel=${id}] button.entry-open`).click();
  const detail = page.locator(`#settings section[data-channel-page=${id}]`);
  await expect(detail).toBeVisible();
  return detail;
}
/** 看板发过的断开请求。 */
function disconnectCalls(page: Page) {
  const calls: string[] = [];
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/disconnect')) calls.push(r.url()); });
  return calls;
}
/** 最底下「断开连接」，原地那一问里点「断开」。 */
async function disconnect(detail: Locator) {
  await detail.getByRole('button', { name: '断开连接', exact: true }).click();
  await detail.getByRole('group', { name: '确认断开' }).getByRole('button', { name: '断开', exact: true }).click();
}

test('U3 待绑定的 Telegram：断开就是「未连接」，待处理里没了，刷新还在；列表和详情页点「连接」都重新给绑定码', async ({ page, yuan }) => {
  yuan.channels.telegram.setState({ state: 'connected' }); // 没绑主人：等绑定
  await yuan.open(page);
  await tasks(page);
  const waiting = page.locator('#workspace button[data-row-channel=telegram]');
  await expect(waiting).toContainText('待绑定');
  const detail = await channelDetail(page, 'telegram');
  const code = detail.locator('p.ch-code[aria-label=绑定码]');
  await expect(code).toHaveText(/^\d{3}\s*\d{3}$/);

  const status = detail.locator('.set-hero-line');
  const connect = detail.locator('.set-hero').getByRole('button', { name: '连接', exact: true });
  const leave = detail.getByRole('button', { name: '断开连接', exact: true });
  await disconnect(detail);
  await expect(status).toHaveText('未连接');
  await expect(connect).toBeEnabled();
  await expect(code).toHaveCount(0);
  await expect(leave).toHaveCount(0);
  // 密钥还在：收着，不摊输入框。
  await expect(detail.getByRole('button', { name: '更换密钥' })).toHaveAttribute('aria-expanded', 'false');
  await expect(detail.locator('input')).toHaveCount(0);
  await expect(waiting).toHaveCount(0);

  await page.reload();
  await openSettings(page, 'channels');
  const row = page.locator('#settings li.entry[data-channel=telegram]');
  await expect(row.locator('.entry-line')).toHaveText('未连接');
  await expect(row.locator('button.entry-act')).toHaveText('连接');
  await closeSettings(page);
  await tasks(page);
  await expect(page.locator('#workspace .ws-tabs')).toBeVisible();
  await expect(waiting).toHaveCount(0);

  // 列表行尾的「连接」直接连，不进详情页。
  await openSettings(page, 'channels');
  await row.locator('button.entry-act').click();
  // 假适配器起来先报 off：等它报完（不再是断开过的），再推成连上。
  await expect(row.locator('.entry-line')).toHaveText('未配置');
  await expect(page.locator('#settings [data-channel-page]')).toHaveCount(0);
  yuan.channels.telegram.setState({ state: 'connected' });
  await expect(row.locator('.entry-line')).toHaveText('待绑定');
  await row.locator('button.entry-open').click();
  await expect(code).toHaveText(/^\d{3}\s*\d{3}$/);

  // 详情页里的「连接」同样走得通。
  await disconnect(detail);
  await expect(status).toHaveText('未连接');
  await connect.click();
  await expect(status).toHaveText('未配置');
  yuan.channels.telegram.setState({ state: 'connected' });
  await expect(code).toHaveText(/^\d{3}\s*\d{3}$/);
});

test('U3 绑好的渠道断开先问一句：取消什么都不发生，确认才断开', async ({ page, yuan }) => {
  await connectChannel(yuan, 'telegram', '@banz');
  await yuan.open(page);
  const calls = disconnectCalls(page);
  const detail = await channelDetail(page, 'telegram');
  const status = detail.locator('.set-hero-line');
  const owner = detail.getByRole('region', { name: '绑定账号' });
  const leave = detail.getByRole('button', { name: '断开连接', exact: true });
  const ask = detail.getByRole('group', { name: '确认断开' });

  await leave.click();
  await expect(ask).toContainText('断开Telegram？');
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  await expect(ask).toHaveCount(0);
  await expect(status).toHaveText('已连接');
  await expect(owner).toContainText('@banz');
  expect(calls).toEqual([]);

  await disconnect(detail);
  await expect(status).toHaveText('未连接');
  await expect(owner).toHaveCount(0);
  await expect(detail.locator('.set-hero').getByRole('button', { name: '连接', exact: true })).toBeVisible();
  expect(calls).toHaveLength(1);
});

test('U3 微信待扫码能断开', async ({ page, yuan }) => {
  yuan.channels.weixin.setState({ state: 'needs_scan', qr: 'yuan-e2e-qr-payload' });
  await yuan.open(page);
  const detail = await channelDetail(page, 'weixin');
  const qr = detail.getByRole('img', { name: '登录二维码' });
  await expect(qr).toBeVisible();
  // 还没登录过的谈不上断开，只有「取消」。
  await expect(detail.getByRole('button', { name: '断开连接', exact: true })).toHaveCount(0);
  await detail.getByRole('button', { name: '取消', exact: true }).click();
  await expect(qr).toHaveCount(0);
  // 扫码渠道没有密钥可留：回到没连过的样子。
  await expect(detail.locator('.set-hero-line')).toHaveText('未登录');
  await expect(detail.getByRole('button', { name: '扫码登录', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '断开连接', exact: true })).toHaveCount(0);
});

const TALK_FIRST = '在微信里先给它发一句话，元才能主动发消息给你';

test('U3 列表里点「扫码登录」直接进页出码，扫上打勾；微信教主人先发一句，他发了就收起', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'channels');
  const row = page.locator('#settings li.entry[data-channel=weixin]');
  await expect(row.locator('.entry-line')).toHaveText('未登录');
  await row.getByRole('button', { name: '扫码登录 微信', exact: true }).click();
  const detail = page.locator('#settings section[data-channel-page=weixin]');
  const qr = detail.getByRole('img', { name: '登录二维码' });
  await expect(qr.locator('svg')).toBeVisible();
  await expect(detail.locator('.ch-sentence')).toHaveText('用微信扫一扫');

  await connectChannel(yuan, 'weixin', 'o9cq8…im');
  await expect(detail.locator('.ch-done')).toBeVisible();
  await expect(detail.locator('.set-hero-line')).toHaveText('已连接');
  await expect(qr).toHaveCount(0);
  await expect(detail.locator('.ch-sentence')).toHaveText(TALK_FIRST);
  await expect(detail.getByRole('button', { name: '取消', exact: true })).toHaveCount(0);

  reply(yuan, '在的');
  await yuan.channels.weixin.say('在吗');
  await expect(detail.getByText(TALK_FIRST)).toHaveCount(0);
  await expect(detail.locator('.ch-done')).toBeVisible();
});

test('U3 扫完没说话就走开，回到微信那页还提醒先发一句；说了就没了', async ({ page, yuan }) => {
  await connectChannel(yuan, 'weixin', 'o9cq8…im');
  await yuan.open(page);
  const detail = await channelDetail(page, 'weixin');
  await expect(detail.locator('.conn-note')).toHaveText(TALK_FIRST);
  reply(yuan, '在的');
  await yuan.channels.weixin.say('在吗');
  await expect(detail.locator('.conn-note')).toHaveCount(0);
  await expect(detail.locator('.set-hero-line')).toHaveText('已连接');
});

test('U3 断开、连接没收到确认：说一句，状态一变就收，按钮还能点', async ({ page, yuan }) => {
  yuan.channels.telegram.setState({ state: 'connected' }); // 等绑定
  await page.route(/\/api\/channels\/telegram\/(disconnect|reconnect)$/, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await yuan.open(page);
  const detail = await channelDetail(page, 'telegram');
  const leave = detail.getByRole('button', { name: '断开连接', exact: true });
  await disconnect(detail);
  // 就在页头下面，不用往下翻着找。
  const why = detail.locator('.set-hero + *').filter({ hasText: UNCONFIRMED });
  await expect(why).toBeVisible();
  await expect(detail.locator('.set-hero-line')).toHaveText('待绑定');
  await expect(detail.locator('p.ch-code[aria-label=绑定码]')).toBeVisible();
  await expect(leave).toBeEnabled();
  // 后来状态变了：那句话跟着收掉。
  yuan.channels.telegram.setState({ state: 'disconnected', error: '连不上' });
  await expect(detail.locator('.set-fixbar')).toContainText('连不上');
  await expect(detail.getByText(UNCONFIRMED)).toHaveCount(0);

  // 列表里写在那一行的名字下面。
  await back(page, '渠道').click();
  const row = page.locator('#settings li.entry[data-channel=telegram]');
  await row.locator('button.entry-act').click();
  await expect(row.locator('.entry-line')).toHaveText(UNCONFIRMED);
  await expect(row.locator('button.entry-act')).toBeEnabled();
  yuan.channels.telegram.setState({ state: 'connected' });
  await expect(row.locator('.entry-line')).toHaveText('待绑定');
});

test('U4 SOUL.md 在看板里改，下一轮发给模型的请求带上新内容', async ({ page, yuan }) => {
  await yuan.open(page);
  await profile(page);
  await page.locator('#workspace button.profile-card[data-text="SOUL.md"]').click();
  const editor = page.locator('section.text-editor[data-text="SOUL.md"]');
  await expect(editor).toBeVisible();
  const area = editor.getByRole('textbox', { name: '人设 内容' });
  await expect(area).toBeVisible();
  const mark = '说话先给结论，再给一句理由 U4-E2E-MARK';
  const before = soulText(yuan.data, 'SOUL.md');
  await area.click();
  await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.press('ControlOrMeta+ArrowDown');
  await page.keyboard.press('Enter'); await page.keyboard.insertText(mark);
  const state = editor.locator('.save-state[aria-label=保存状态]');
  await expect(state).toHaveAttribute('data-status', 'saved', { timeout: 10000 });
  await expect(state).toHaveText('已保存');
  const after = readFileSync(join(yuan.data, 'soul', 'SOUL.md'), 'utf8');
  expect(after).toContain(mark);
  // 排好版只是看着排好了：原来的字原样留着。
  expect(after.startsWith(before.trimEnd())).toBe(true);
  await clean(page);
  await editor.scrollIntoViewIfNeeded();
  await shot(page, 'U4');

  // 回到对话再说一句：模型收到的请求里有这行新话。
  const seen = yuan.llm.requests.length;
  reply(yuan, '收到');
  await page.getByRole('button', { name: '返回资料', exact: true }).click();
  await yuan.send(page, '你现在怎么说话');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '收到' }).last()).toBeVisible({ timeout: 15000 });
  const bodies = yuan.llm.requests.slice(seen).map(r => JSON.stringify(r.body));
  expect(bodies.some(body => body.includes('U4-E2E-MARK'))).toBe(true);
});

test.describe('U5 没仓库的任务', () => {
  test.use({ workerScene: 'plain-doc' });
  test('结束后是文档缩略卡和文件夹钮，没有三格摘要、「改动」和「丢弃分支」', async ({ page, yuan }) => {
    await yuan.open(page);
    const gate = createGate();
    yuan.llm.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '调研插话机制', goal: '写一份调研', worker: 'claude-code' } }], pauseAfterChars: 1, text: '记', gate }, { text: '任务已经记下' });
    await yuan.send(page, '派任务 调研插话机制');
    gate.release();
    const line = page.getByLabel('工人任务：调研插话机制', { exact: true });
    await expect(line).toBeAttached({ timeout: 20000 });
    await line.click();
    const thread = page.getByRole('region', { name: '任务详情：调研插话机制', exact: true });
    await expect(thread).toBeVisible({ timeout: 15000 });
    const file = thread.locator('.doc-card').filter({ hasText: '插话机制调研.md' });
    await expect(file).toBeVisible({ timeout: 40000 });
    // 没仓库：不画三格摘要，文档是缩略卡，别的文件收进文件夹钮。
    await expect(thread.locator('.folder-btn')).toBeVisible();
    await expect(thread.locator('section.result-card')).toHaveCount(0);
    await expect(thread.locator('.facts')).toHaveCount(0);
    await expect(thread).not.toContainText('改动');
    await expect(thread).not.toContainText('丢弃分支');
    await file.scrollIntoViewIfNeeded();
    await clean(page);
    await shot(page, 'U5');
  });
});

test('U6 顶栏水滴：读屏名字说在做什么；渠道掉线变「需要你」，任务钮出角标，任务页待你确认顶上多一行', async ({ page, yuan }) => {
  const slow = await slowPage();
  try {
    await connectChannel(yuan, 'telegram', '@banz');
    yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
    await yuan.open(page);
    const float = page.locator('button.who-main');
    await expect(float).toHaveAttribute('data-state', 'idle', { timeout: 15000 });

    yuan.llm.plan.push({ toolCalls: [{ name: 'web_fetch', arguments: { url: slow.url } }] }, { text: '读完了' });
    await yuan.send(page, '读一下那个网页');
    await expect(float).toHaveAttribute('data-state', 'work', { timeout: 20000 });
    await expect(float).toHaveAccessibleName(/在读/);
    await clean(page);
    await shot(page, 'U6-在做事');
    slow.release();
    await expect(page.locator('article.msg-yuan').filter({ hasText: '读完了' })).toBeVisible({ timeout: 20000 });

    yuan.channels.telegram.setState({ state: 'disconnected', error: '连不上' });
    await expect(float).toHaveAttribute('data-state', 'need', { timeout: 15000 });
    await expect(float).toHaveAccessibleName(/需要你/);
    await expect(float).toHaveAccessibleName(/需要你，Telegram连接已断开/);
    await expect(page.locator('button.head-toggle[aria-label="任务"] .signal[data-tone=warn]')).toBeVisible();
    await tasks(page);
    const dropped = page.locator('#workspace button[data-row-channel]');
    await expect(dropped).toHaveCount(1);
    await expect(dropped.first()).toContainText('Telegram');
    await dropped.first().scrollIntoViewIfNeeded();
    await clean(page);
    await shot(page, 'U6');
  } finally { slow.close(); }
});


// R1–R7：11-11 看板重做加的行为（ui.md 第 14 节）。不在 SPEC 第十章的验收表里，只跟 pnpm e2e 跑，不拍图。
test('R1 往上翻对话：滚到顶载入更早的消息', async ({ page, yuan }) => {
  await yuan.open(page);
  const messages = page.locator('[data-message-id]');
  await expect(messages.first()).toBeVisible({ timeout: 15000 });
  const before = await messages.count();
  // 历史有 25 轮、窗口只给最近 20 条，所以顶上一定还有更早的。
  // 刚打开时对话自己也在滚到底，撞在同一帧会被拉回去：没翻出来就再滚一次。
  await expect.poll(async () => {
    await page.getByRole('log', { name: '对话' }).evaluate(log => { log.scrollTop = 0; });
    return messages.count();
  }, { timeout: 15000 }).toBeGreaterThan(before);
});

test('R2 Markdown：加粗、列表、代码块可复制；远程图片不加载', async ({ page, yuan }) => {
  await yuan.open(page);
  reply(yuan, '**重点** 在这里\n\n- 第一项\n- 第二项\n\n```\npnpm check\n```\n\n![x](http://127.0.0.1:9/a.png)');
  await yuan.send(page, '给我格式化的回复');
  const last = page.locator('div.msg-text[data-message-text]').filter({ hasText: '第一项' });
  await expect(last).toBeVisible({ timeout: 15000 });
  await expect(last.locator('strong')).toHaveText('重点');
  await expect(last.locator('li')).toHaveCount(2);
  await expect(last.locator('pre code')).toHaveText('pnpm check');
  await expect(last.locator('img')).toHaveCount(0);
  await expect(last.getByRole('button', { name: '复制', exact: true })).toBeVisible();
});

test('R3 记忆页：档案和偏好都列出来；展开有出处的一条，回到原话后那句在对话里被聚焦', async ({ page, yuan }) => {
  await yuan.open(page);
  await profile(page, 'memory');
  await expect(page.getByRole('region', { name: '档案', exact: true })).toContainText('工作日七点起');
  await expect(page.getByRole('region', { name: '偏好', exact: true })).toContainText('回话要短');
  const row = page.locator('.cm-line').filter({ hasText: '工作日七点起' });
  await row.hover();
  await row.getByRole('button', { name: '原话', exact: true }).click();
  await expect(page.locator('.doc-src .mem-quote')).toContainText('线索的原消息');
  await page.locator('.doc-src').getByRole('button', { name: '回到原话', exact: true }).click();
  const original = page.locator('[data-message-id]').filter({ hasText: '线索的原消息' });
  await expect(original).toBeFocused({ timeout: 15000 });
  await expect(original).toBeInViewport({ timeout: 15000 });
});

test('R4 删除：元提出预览，待删除的记忆里出现一行，点开确认后这行消失', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'propose_forget', arguments: { terms: ['历史占位 7'] } }] }, { text: '预览出来了，等你在看板上确认。' });
  await yuan.send(page, '把历史占位 7 删除');
  await profile(page, 'memory');
  const row = page.locator('#workspace button.ws-row[data-forget]');
  await expect(row).toHaveCount(1, { timeout: 30000 });
  await row.click();
  const detail = page.locator('section.forget-detail');
  await detail.getByRole('button', { name: '删除', exact: true }).click();
  await detail.getByRole('alert').getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.locator('section.forget-detail')).toHaveCount(0, { timeout: 15000 });
  await expect(row).toHaveCount(0);
});

test('R5 渠道详情页按 Esc 回到列表，设置不关', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'channels');
  await page.locator('#settings li.entry[data-channel=feishu] button.entry-open').click();
  await expect(page.locator('#settings [data-channel-page]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings [data-channel-page]')).toHaveCount(0);
  await expect(page.locator('#settings')).toBeVisible();
  await expect(page.locator('#settings li.entry[data-channel]')).toHaveCount(4);
});

test('R6 没配置的渠道：靠扫码的点一下就出二维码，靠密钥的直接给输入框', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'channels');
  await page.locator('#settings li.entry[data-channel=whatsapp] button.entry-open').click();
  const detail = page.locator('#settings [data-channel-page]');
  await expect(detail.locator('input')).toHaveCount(0);
  await detail.getByRole('button', { name: '扫码登录', exact: true }).click();
  await expect(detail.getByRole('button', { name: '扫码登录', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('img', { name: '登录二维码' }).locator('svg')).toBeVisible();
  await back(page, '渠道').click();
  await page.locator('#settings li.entry[data-channel=feishu] button.entry-open').click();
  await expect(detail.getByLabel('飞书 App ID', { exact: true })).toBeVisible();
  await expect(detail.getByLabel('飞书 App Secret', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '扫码登录', exact: true })).toHaveCount(0);
});

test('R8 不带码打开：门口只有一条打开看板的命令，没有输入框', async ({ page, yuan }) => {
  await page.goto(`http://yuan.localhost:${yuan.proxy.port}/`);
  const cmd = page.locator('main.gate button.cmd');
  await expect(cmd).toHaveText(yuanCommand(yuan.data, 'open'));
  await expect(page.locator('html')).toHaveAttribute('data-locked', '');
  await expect(page.locator('input, textarea')).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(1);
});

test('R7 各页没有灰掉的按钮', async ({ page, yuan }) => {
  await yuan.open(page);
  const none = () => expect(page.locator('#workspace button:disabled')).toHaveCount(0);
  await tasks(page); await none();
  // 点待你处理的第一件，进去是详情；详情里用返回钮回列表。最上面那行是随记，另有自己的页。
  await page.locator('#workspace button.ws-row:not([data-row-note])').first().click();
  await none();
  await page.getByRole('button', { name: '返回任务列表' }).click();
  await tasks(page, '全部'); await none();
  await tasks(page, '定时'); await none();
  await profile(page); await none();
  await page.locator('#workspace [data-page=memory]').click(); await none();
  await page.getByRole('button', { name: '返回资料', exact: true }).click();
  // 设置的各节：模型、渠道、技能这些搬进了设置，一节一节看。有几节不一定有，左栏列出哪几节就看哪几节。
  await openSettings(page, 'general');
  const labels = await page.locator('#settings .settings-tab').allInnerTexts();
  expect(labels).toEqual(expect.arrayContaining([SECTION_LABELS.models, SECTION_LABELS.connectors, SECTION_LABELS.channels]));
  for (const label of labels) {
    await page.locator('#settings .settings-tab', { hasText: new RegExp(`^${label}$`) }).click();
    await expect(page.locator(`#settings section.settings-main[aria-label="${label}"]`)).toBeVisible();
    await expect(page.locator('#settings button:disabled')).toHaveCount(0);
  }
  await closeSettings(page);
});
