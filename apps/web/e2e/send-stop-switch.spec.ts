// 发、停、切对话遇到不顺：没发成的话不丢、刷新不丢草稿、断网切对话、点停、改名没成。
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const subRows = (page: Page) => side(page).locator('ul.side-subs button.side-row');
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const form = (page: Page) => page.locator('form.composer');
const box = (page: Page) => form(page).locator('textarea');
const button = (page: Page, name: string) => form(page).getByRole('button', { name, exact: true });
const mine = (page: Page, text: string) => page.locator('article.msg-banz').filter({ hasText: text });
const status = (page: Page) => page.locator('header.chat-head .who-status');
const messages = (url: URL) => url.pathname === '/api/messages';
const rows = (yuan: Yuan, text: string) => (yuan.ledger.db.prepare('SELECT count(*) AS n FROM inbound WHERE body LIKE ?').get(`%${text}%`) as { n: number }).n;
const say = async (page: Page, text: string) => { await box(page).fill(text); await button(page, '发送').click(); };
const newSide = async (page: Page) => {
  const before = await subRows(page).count();
  await side(page).getByRole('button', { name: '旁聊', exact: true }).click();
  await expect(subRows(page)).toHaveCount(before + 1);
};
type Sent = { text: string; client_id: string; reply_to?: string; files?: { name: string; data: string }[]; folders?: string[] };
const posted = (page: Page) => {
  const all: Sent[] = [];
  page.on('request', r => { if (r.method() === 'POST' && messages(new URL(r.url()))) all.push(r.postDataJSON() as Sent); });
  return all;
};

for (const [label, width] of [['宽屏', 1280], ['窄屏', 390]] as const) {
  test(`${label}：元在回的时候打字，停换成发送，话筒不挪；删空换回停，补的话发得出去`, async ({ page, yuan }) => {
    await page.setViewportSize({ width, height: 800 });
    await yuan.open(page);
    const gate = createGate();
    yuan.llm.plan.push({ text: '慢慢回复', pauseAfterChars: 1, gate });
    try {
      await say(page, '开始');
      await expect(button(page, '停')).toBeVisible();
      await expect(button(page, '发送')).toHaveCount(0);
      const before = await button(page, '语音输入').boundingBox();
      await box(page).fill('回着的时候又打的字');
      await expect(button(page, '发送')).toBeVisible();
      await expect(button(page, '停')).toHaveCount(0);
      expect(await button(page, '语音输入').boundingBox()).toEqual(before);
      // 两颗钮和输入框谁也不压谁，都在屏幕里。
      const boxes = await Promise.all([box(page), button(page, '语音输入'), button(page, '发送')].map(async l => await l.boundingBox() ?? { x: -1, width: 0 }));
      // 从左到右排着，前一个的右沿不过后一个的左沿。
      let right = 0;
      for (const { x, width: w } of boxes) { expect(x).toBeGreaterThanOrEqual(right - 0.5); right = x + w; }
      expect(right).toBeLessThanOrEqual(width);
      await box(page).fill('');
      await expect(button(page, '停')).toBeVisible();
      await expect(button(page, '发送')).toHaveCount(0);
      await say(page, '回着的时候又打的字');
      await expect(mine(page, '回着的时候又打的字')).toBeVisible();
      await expect.poll(() => rows(yuan, '回着的时候又打的字')).toBe(1);
      await expect(box(page)).toHaveValue('');
      await button(page, '停').click();
      await expect(button(page, '停')).toHaveCount(0);
    } finally { gate.release(); }
  });
}

test('没发成的话：切走再回来、刷新之后都在；重发沿用同一个号、带齐引用和附件，core 只记一条', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '被引用的那句' });
  await yuan.open(page);
  await say(page, '先聊一句');
  const bubble = page.locator('article.msg-yuan').filter({ hasText: '被引用的那句' });
  await expect(bubble).toBeVisible();
  await page.route(messages, route => route.request().method() === 'POST' ? route.abort() : route.fallback());
  const sent = posted(page);
  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({ name: '备忘.txt', mimeType: 'text/plain', buffer: Buffer.from('蓝鲸') });
  await say(page, '没发成的一句');
  const item = mine(page, '没发成的一句');
  await expect(item.getByRole('button', { name: '重发', exact: true })).toBeVisible();

  await newSide(page);
  await expect(mine(page, '没发成的一句')).toHaveCount(0);
  await yuanRow(page).click();
  await expect(item.getByRole('button', { name: '移除', exact: true })).toBeVisible();

  await page.reload();
  await expect(item.getByRole('button', { name: '重发', exact: true })).toBeVisible();
  await expect(item).toContainText('备忘.txt');
  await page.unroute(messages);
  yuan.llm.plan.push({ text: '这次收到了' });
  await item.getByRole('button', { name: '重发', exact: true }).click();
  await expect(page.locator('article.msg-yuan').filter({ hasText: '这次收到了' })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[1]).toMatchObject({ reply_to: expect.any(String), files: [{ name: '备忘.txt' }] });
  expect(rows(yuan, '没发成的一句')).toBe(1);
  await page.reload();
  await expect(mine(page, '没发成的一句')).toHaveCount(1);
  await expect(page.getByText('没有收到确认')).toHaveCount(0);
});

test('换了对话之后才失败的：记在原来那条上；撤掉后刷新不回来', async ({ page, yuan }) => {
  await yuan.open(page);
  let fail!: () => void;
  const held = new Promise<void>(r => { fail = r; });
  await page.route(messages, async route => { if (route.request().method() !== 'POST') { await route.fallback(); return; } await held; await route.abort(); });
  await say(page, '路上的一句');
  await newSide(page);
  fail();
  await page.waitForTimeout(300);
  await expect(mine(page, '路上的一句')).toHaveCount(0);
  await yuanRow(page).click();
  const item = mine(page, '路上的一句');
  await expect(item).toContainText('没有收到确认');
  await item.getByRole('button', { name: '移除', exact: true }).click();
  await page.reload();
  await expect(box(page)).toBeVisible();
  await expect(item).toHaveCount(0);
});

test('草稿挂的附件、文件夹和引用，刷新后还在；发出去就清掉', async ({ page, yuan }) => {
  yuan.llm.plan.push({ text: '被引用的那句' });
  await yuan.open(page);
  await say(page, '先聊一句');
  const bubble = page.locator('article.msg-yuan').filter({ hasText: '被引用的那句' });
  await bubble.hover();
  await bubble.getByRole('button', { name: '回复', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({ name: '草稿.txt', mimeType: 'text/plain', buffer: Buffer.from('蓝鲸') });
  await page.evaluate(() => {
    const file = new File([''], '笔记');
    const entry = { isDirectory: true, name: '笔记', createReader: () => ({ readEntries: (ok: (list: unknown[]) => void) => ok([]) }) };
    const dataTransfer = { types: ['Files'], files: [file], items: [{ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file }] };
    for (const type of ['dragenter', 'dragover', 'drop']) { const event = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(event, 'dataTransfer', { value: dataTransfer }); document.querySelector('.board')?.dispatchEvent(event); }
  });
  const chips = form(page).locator('ul.composer-files li');
  await expect(chips).toHaveCount(2);
  await expect(chips.filter({ hasText: '笔记' })).not.toContainText('查找中');
  await expect(form(page).locator('.composer-reply')).toContainText('被引用的那句');

  await page.reload();
  await expect(chips).toHaveCount(2);
  await expect(form(page).locator('.composer-reply')).toContainText('被引用的那句');
  const sent = posted(page);
  await say(page, '带着它们发');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ reply_to: expect.any(String), files: [{ name: '草稿.txt', data: Buffer.from('蓝鲸').toString('base64') }], folders: [expect.any(String)] });
  await expect(mine(page, '带着它们发')).toHaveCount(1);
  await page.reload();
  await expect(box(page)).toBeVisible();
  await expect(chips).toHaveCount(0);
  await expect(form(page).locator('.composer-reply')).toHaveCount(0);
});

test('断网切对话：去过的先显示上次内容，没拉到过的说没连上；连上自动补拉，没有漏接的错误', async ({ page, yuan }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  yuan.llm.plan.push({ text: '主线的回答' });
  await yuan.open(page);
  await say(page, '主线的话');
  await expect(log(page)).toContainText('主线的回答');
  await newSide(page);
  const sideRow = subRows(page).first();
  yuan.llm.plan.push({ text: '旁聊的回答' });
  await say(page, '旁聊的话');
  await expect(log(page)).toContainText('旁聊的回答');
  await page.reload();
  // 刷新后内存里什么都没有：停在旁聊上，只读过这一条。
  await expect(log(page)).toContainText('旁聊的回答');

  yuan.proxy.cut();
  await yuanRow(page).click();
  await expect(log(page).getByRole('alert')).toContainText('连接失败');
  await expect(log(page).getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await sideRow.click();
  await expect(log(page)).toContainText('旁聊的回答');
  await expect(log(page).getByText('连接失败')).toHaveCount(0);
  await yuanRow(page).click();
  await expect(log(page).getByText('连接失败')).toBeVisible();

  yuan.proxy.restore();
  await expect(log(page)).toContainText('主线的回答');
  await expect(log(page).getByText('连接失败')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('只是这一次没拉到：点重试就拉回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await page.reload();
  await expect(box(page)).toBeVisible();
  await page.route(messages, route => route.request().method() === 'GET' ? route.abort() : route.fallback());
  await yuanRow(page).click();
  const retry = log(page).getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeVisible();
  await page.unroute(messages);
  await retry.click();
  await expect(log(page)).toContainText('历史回复 24');
  await expect(retry).toHaveCount(0);
});

test('点停：头上写「停止中」；没送到说没送到，能再点', async ({ page, yuan }) => {
  await yuan.open(page);
  const gate = createGate();
  yuan.llm.plan.push({ text: '慢慢回复', pauseAfterChars: 1, gate });
  try {
    await say(page, '开始');
    const stopUrl = (url: URL) => url.pathname === '/api/agent/stop';
    let go!: () => void;
    const held = new Promise<void>(r => { go = r; });
    await page.route(stopUrl, async route => { await held; await route.abort(); });
    await button(page, '停').click();
    await expect(status(page)).toHaveText('停止中');
    go();
    await expect(form(page).getByRole('alert')).toHaveText('停止请求未送达，请重试');
    await expect(status(page)).not.toHaveText('停止中');
    await page.unroute(stopUrl);
    await button(page, '停').click();
    await expect(button(page, '停')).toHaveCount(0);
    await expect(status(page)).not.toHaveText('停止中');
    await expect(form(page).getByRole('alert')).toHaveCount(0);
  } finally { gate.release(); }
});

test('改名没送到：名字退回原样，说一句没改成', async ({ page, yuan }) => {
  await yuan.open(page);
  await newSide(page);
  await say(page, '原来的名字');
  const row = subRows(page).filter({ hasText: '原来的名字' });
  await expect(row).toBeVisible();
  await page.route(url => url.pathname.startsWith('/api/conversations'), route => route.abort());
  await row.hover();
  await row.locator('xpath=following-sibling::button[contains(@class,"side-more")]').click();
  await page.getByRole('menuitem', { name: '改名', exact: true }).click();
  await page.getByRole('textbox', { name: '新名字' }).fill('改后的名字');
  await page.getByRole('textbox', { name: '新名字' }).press('Enter');
  await expect(side(page).getByRole('alert')).toHaveText('修改失败，未连接到元');
  await expect(row).toBeVisible();
  await expect(side(page).getByText('改后的名字')).toHaveCount(0);
});

test('左栏挪位、给元改名没送到：退回原样，说一句没成', async ({ page, yuan }) => {
  const row = (id: string, title: string, position: number) => ({ id, kind: 'agent', title, parent: null, pinned: false, position, last: null, status: 'idle', doing: null, agent: null, bot: null, task: null });
  // 直连对话要连一家 agent，这里只看左栏：列表给两条现成的。
  await page.route(url => url.pathname === '/api/conversations', route => route.fulfill({ json: { conversations: [row('c-a', '甲', 0), row('c-b', '乙', 1)], agents: [] } }));
  await page.route(url => url.pathname.startsWith('/api/conversations/') || url.pathname === '/api/settings/name', route => route.abort());
  // 首屏那一次带着真的列表：不给它，看板就照旧单独要，走到上面的假列表。
  await page.route('**/api/bootstrap*', route => route.fulfill({ status: 404, json: { error: '接口不存在' } }));
  await yuan.open(page);
  const names = side(page).locator('section.side-lower button.side-row[data-conv]');
  await expect(names).toHaveText([/甲/, /乙/]);
  await names.first().press('Alt+ArrowDown');
  await expect(form(page).getByRole('alert')).toHaveText('没放成');
  await expect(names).toHaveText([/甲/, /乙/]);

  await page.getByRole('button', { name: /元的资料/ }).click();
  const name = page.getByRole('textbox', { name: '名字', exact: true });
  await name.fill('新元');
  await name.press('Enter');
  await expect(form(page).getByRole('alert')).toHaveText('重命名失败');
  await expect(name).toHaveValue('元');
});
