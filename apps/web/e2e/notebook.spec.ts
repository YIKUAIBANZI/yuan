import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';

for (const width of [1360,390,320]) test('随记与待办 · 聊天和面板 '+width,async({yuan,page})=>{
  await page.setViewportSize({width,height:860});
  await yuan.open(page);
  const original='记一下，以后挂件也可以离线同步';
  yuan.llm.plan.push({toolCalls:[{name:'jot',arguments:{op:'add',kind:'idea',text:'挂件离线同步',topic:'硬件'}}]},{text:'记到硬件里了。'});
  await yuan.send(page,original);
  const receipt=page.locator('.nb-receipt').last();
  await expect(receipt).toContainText('挂件离线同步');
  await receipt.click();
  const pane=page.locator('#workspace');
  const click=(name:string)=>pane.getByRole('button',{name,exact:true}).click();
  await expect(pane.locator('blockquote')).toHaveText(original);
  await click('转为待办');
  await pane.getByLabel('待办内容').fill('验证蓝牙断连恢复');
  await pane.getByRole('button',{name:/^截止日期/}).click();
  await pane.getByRole('group',{name:'常用日期'}).getByRole('button',{name:/^(?:下周一|一周后)$/}).last().click(); // 周一那天两个是同一天，只留「下周一」
  await pane.getByRole('button',{name:/^提醒/}).click();
  await click('明天 09:00');
  await click('保存');
  await click('先别催');
  await click('不设日期，由我主动恢复');
  await expect(pane).toContainText('等我主动提起');
  await expect(pane).toContainText(/提醒 .*09:00 · 待触发/);
  await page.evaluate(async()=>{ await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))); });
  await page.screenshot({path:test.info().outputPath('detail-'+width+'.png')});
  await click('回到对话');
  await expect(page.locator('.msg-banz').filter({hasText:original})).toBeInViewport();
  await page.locator('.chat-head button[aria-label="任务"]').click();
  if(await pane.getByRole('button',{name:'返回',exact:true}).count()) await click('返回');
  await pane.locator('[data-row-note=home]').click();
  await click('新建随记');
  await pane.locator('textarea').fill('给外壳留一个可拆装的卡扣');
  await click('保存随记');
  await expect(pane).toContainText('可拆装');
  await expect(pane).toContainText('验证蓝牙断连恢复');
  await expect.poll(()=>pane.locator('.nb').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.evaluate(async()=>{ await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))); });
  await page.screenshot({path:test.info().outputPath('home-'+width+'.png')});
  await click('完成 验证蓝牙断连恢复');
  await click('撤销');
  await click('搜索全部');
  await pane.getByRole('searchbox').fill('以后挂件');
  await pane.getByText('验证蓝牙断连恢复',{exact:false}).first().click();
  // 误点完成再撤销：先别催和没响的提醒都还在。
  await expect(pane).toContainText('等我主动提起');
  await expect(pane).toContainText('待触发');
  await click('改为随记');
  await click('归档');
  await expect(pane).toContainText('已归档');
  await click('返回');
  await click('返回');
  await click('查看提醒');
  await click('新建提醒');
  await pane.locator('textarea').fill('拿样品');
  await click('明天 09:00');
  await click('创建提醒');
  await expect(pane.locator('[data-group=mine]')).toContainText('拿样品');
  await pane.getByText('拿样品',{exact:false}).first().click();
  await click('改期');
  await click('明天 09:00');
  await click('推后 30 分钟');
  await click('保存');
  await expect(pane.locator('[data-group=mine]')).toContainText('9:30');
  await click('取消提醒');
  await expect(pane).not.toContainText('拿样品');
});

test('今天页直接列待办：先到期的在前、最多三件，勾掉能撤销，标题进随记与待办',async({yuan,page})=>{
  await yuan.open(page);
  await page.evaluate(async()=>{
    for(const [text,due_on] of [['买耳机'],['续身份证','2030-05-06'],['寄证明','2020-01-01'],['交材料','2030-01-01']])
      await fetch('/api/notebook',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({op:'add',kind:'todo',text,...(due_on&&{due_on})})});
  });
  await page.reload();
  const group=page.locator('#workspace').getByRole('region',{name:'随记与待办',exact:true});
  // 右栏宽屏默认开着，刚重载时还没画出来：看钮按没按下，不看面板在不在，不然一点反而关掉。
  const toggle=page.locator('.chat-head button[aria-label="任务"]');
  if(await toggle.getAttribute('aria-pressed')!=='true') await toggle.click();
  const rows=group.locator('.task-row');
  await expect(rows).toHaveText([/寄证明.*逾期/,/交材料/,/续身份证/]);
  await group.getByRole('button',{name:'办完 寄证明',exact:true}).click();
  await expect(rows).toHaveText([/交材料/,/续身份证/,/买耳机/]);
  await group.getByRole('button',{name:'撤销',exact:true}).click();
  await expect(rows.first()).toContainText('寄证明');
  await rows.first().click();
  await expect(page.locator('#workspace blockquote')).toHaveText('寄证明');
  await page.locator('#workspace').getByRole('button',{name:'返回',exact:true}).click();
  await group.locator('[data-row-note=home]').click();
  await expect(page.locator('#workspace')).toContainText('我的待办');
});

test('新建提醒只打一句话：点「明天 09:00」回车就建好；月历点一天能改日期', async ({ yuan, page }) => {
  await yuan.open(page);
  const toggle = page.locator('.chat-head button[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const pane = page.locator('#workspace');
  const click = (name: string) => pane.getByRole('button', { name, exact: true }).click();
  await pane.locator('.ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
  await pane.getByRole('button', { name: '新建提醒' }).first().click();
  await pane.locator('textarea').fill('带上门禁卡');
  await click('明天 09:00');
  await pane.locator('textarea').press('Enter');
  const mine = pane.locator('[data-group=mine]');
  await expect(mine).toContainText('带上门禁卡');
  await expect(mine).toContainText('9:00');

  await mine.getByText('带上门禁卡', { exact: false }).first().click();
  await click('改期');
  await pane.getByRole('button', { name: /^日期/ }).click();
  await click('下个月');
  const day = pane.locator('.cal-day:not([data-out])[data-day$="-15"]');
  const picked = present(await day.getAttribute('data-day'));
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await click('保存');
  await expect(mine).toContainText(`${Number(picked.slice(5, 7))}月15日`);
});

/** 从看板自己的接口建一条，回它的 id。 */
const add = (page: Page, args: object) => page.evaluate(async body =>
  ((await (await fetch('/api/notebook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as { id: string }).id, { op: 'add', ...args });
/** 刷新后从今天页进「随记与待办」。 */
async function openBook(page: Page) {
  await page.reload();
  const toggle = page.locator('.chat-head button[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.locator('#workspace [data-row-note=home]').click();
}
const openEntry = async (page: Page, id: string) => { await openBook(page); await page.locator(`#workspace [data-row-note="${id}"]`).click(); };
const press = (page: Page, name: string) => page.locator('#workspace').getByRole('button', { name, exact: true }).click();
const entry = (yuan: Yuan, id: string) => yuan.ledger.db.prepare('SELECT kind,status,archived_at,text,goal,topic FROM recents WHERE id=?').get(id) as
  { kind: string; status: string; archived_at: string | null; text: string; goal: string | null; topic: string | null };
const alarms = (yuan: Yuan) => (yuan.ledger.db.prepare("SELECT at FROM schedules WHERE purpose='reminder' AND enabled=1 AND deleted_at IS NULL ORDER BY at").all() as { at: string }[]).map(r => r.at);
const writes = (page: Page) => {
  const seen: Record<string, unknown>[] = [];
  page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/notebook') seen.push(r.postDataJSON() as Record<string, unknown>); });
  return seen;
};

test('展开又收起「更改提醒」什么都没改：显示的时间不变，保存不带提醒', async ({ yuan, page }) => {
  await yuan.open(page);
  const id = await add(page, { kind: 'todo', text: '交材料', notify_at: '2030-05-06 09:00' });
  const before = alarms(yuan);
  await openEntry(page, id);
  await press(page, '编辑待办');
  const sent = writes(page);
  const fold = page.locator('#workspace').getByRole('button', { name: /^更改提醒/ });
  await expect(fold).toContainText('5月6日 周一 09:00');
  const shown = await fold.innerText();
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  expect(await fold.innerText()).toBe(shown);
  await page.locator('#workspace .nb-topic-input').fill('证件');
  await press(page, '保存');
  await expect.poll(() => entry(yuan, id).topic).toBe('证件');
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty('notify_at');
  expect(sent[0]?.was).not.toHaveProperty('notify_at');
  expect(alarms(yuan)).toEqual(before);
});

// 23:30 往后半小时是第二天，00:00 往前半小时是前一天；按钮和 ↑↓ 一样。
async function acrossMidnight(page: Page, date: (day: '明天' | '后天') => Promise<void>) {
  const pane = page.locator('#workspace');
  const hour = pane.getByRole('spinbutton', { name: '提醒时间，时' });
  const minute = pane.getByRole('spinbutton', { name: '提醒时间，分' });
  const at = async (day: '明天' | '后天', time: string) => {
    await expect(hour).toHaveValue(time.slice(0, 2));
    await expect(minute).toHaveValue(time.slice(3));
    await date(day);
  };
  await press(page, '明天 09:00');
  await hour.fill('23');
  await minute.fill('30');
  await at('明天', '23:30');
  await press(page, '推后 30 分钟');
  await at('后天', '00:00');
  await press(page, '提前 30 分钟');
  await at('明天', '23:30');
  await hour.press('ArrowUp');
  await at('后天', '00:30');
  await hour.press('ArrowDown');
  await at('明天', '23:30');
  await minute.fill('55');
  await minute.press('ArrowUp');
  await at('后天', '00:00');
  await minute.press('ArrowDown');
  await at('明天', '23:55');
  await minute.press('ArrowUp');
  await at('后天', '00:00');
}
/** core 时区（Asia/Shanghai）里后天零点。 */
const dayAfterMidnight = () => {
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 2 * 86_400_000);
  return new Date(`${day}T00:00:00+08:00`).toISOString();
};

test('新建提醒跨午夜加减：日期跟着走，存下的是那一天', async ({ yuan, page }) => {
  await yuan.open(page);
  await openBook(page);
  await press(page, '查看提醒');
  await press(page, '新建提醒');
  const pane = page.locator('#workspace');
  await pane.locator('textarea').fill('赶末班车');
  await acrossMidnight(page, day => expect(pane.getByRole('button', { name: /^日期/ })).toContainText(day));
  await press(page, '创建提醒');
  await expect.poll(() => alarms(yuan)).toEqual([dayAfterMidnight()]);
});

test('改待办的提醒跨午夜加减：日期跟着走', async ({ yuan, page }) => {
  await yuan.open(page);
  const id = await add(page, { kind: 'todo', text: '赶末班车' });
  await openEntry(page, id);
  await press(page, '编辑待办');
  const fold = page.locator('#workspace').getByRole('button', { name: /^提醒(?!时间)/ });
  await fold.click();
  await acrossMidnight(page, day => expect(fold).toContainText(day));
  await press(page, '保存');
  await expect.poll(() => alarms(yuan)).toEqual([dayAfterMidnight()]);
});

test('改期跨午夜加减：日期跟着走', async ({ yuan, page }) => {
  await yuan.open(page);
  await page.evaluate(() => fetch('/api/notebook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'remind', text: '赶末班车', notify_at: '2030-05-06 09:00' }) }));
  await openBook(page);
  await press(page, '查看提醒');
  const pane = page.locator('#workspace');
  await pane.getByText('赶末班车', { exact: false }).first().click();
  await press(page, '改期');
  await acrossMidnight(page, day => expect(pane.getByRole('button', { name: /^日期/ })).toContainText(day));
  await press(page, '保存');
  await expect.poll(() => alarms(yuan)).toEqual([dayAfterMidnight()]);
});

// 两个窗口开着同一条的编辑页。
async function twoEditors(page: Page, yuan: Yuan, context: BrowserContext) {
  await yuan.open(page);
  const id = await add(page, { kind: 'idea', text: '原来的内容' });
  await openEntry(page, id);
  // 右栏停在哪一页记在浏览器里：后开的窗口直接就在这一条上。
  const other = await context.newPage();
  await yuan.open(other);
  for (const each of [page, other]) {
    await press(each, '编辑随记');
    await expect(body(each)).toHaveValue('原来的内容');
  }
  return { id, other };
}
const body = (page: Page) => page.locator('#workspace').getByRole('textbox', { name: '随记内容' });
const topic = (page: Page) => page.locator('#workspace .nb-topic-input');
const clash = (page: Page) => page.locator('#workspace').getByRole('region', { name: '已在别处更新' });
const save = async (page: Page) => {
  const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/notebook');
  await press(page, '保存');
  return (await response).status();
};

for (const [keep, final] of [['使用已保存的', '甲页改的'], ['保留我的', '乙页改的']] as const) test(`两页改同一条，后存的看到冲突，选「${keep}」`, async ({ yuan, page, context }) => {
  const { id, other } = await twoEditors(page, yuan, context);
  await body(page).fill('甲页改的');
  expect(await save(page)).toBe(200);
  await body(other).fill('乙页改的');
  expect(await save(other)).toBe(409);
  await expect(clash(other)).toContainText('甲页改的');
  await expect(body(other)).toHaveValue('乙页改的');
  expect(entry(yuan, id).text).toBe('甲页改的');
  await expect(other.locator('#workspace').getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await press(other, keep);
  await expect(clash(other)).toHaveCount(0);
  await expect(body(other)).toHaveValue(final);
  await press(other, '保存');
  await expect(body(other)).toHaveCount(0);
  await expect(other.locator('#workspace blockquote')).toBeVisible();
  await expect.poll(() => entry(yuan, id).text).toBe(final);
});

test('编辑着的时候窗口重新聚焦读到别处的新内容：不等保存就提示', async ({ yuan, page, context }) => {
  const { id, other } = await twoEditors(page, yuan, context);
  await body(other).fill('乙页改的');
  await body(page).fill('甲页改的');
  expect(await save(page)).toBe(200);
  await other.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(clash(other)).toContainText('甲页改的');
  await expect(body(other)).toHaveValue('乙页改的');
  expect(entry(yuan, id).text).toBe('甲页改的');
});

test('两页改的是不同的项：不提示冲突，两处都存下', async ({ yuan, page, context }) => {
  const { id, other } = await twoEditors(page, yuan, context);
  await body(page).fill('甲页改的');
  expect(await save(page)).toBe(200);
  await topic(other).fill('乙页的主题');
  await other.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(clash(other)).toHaveCount(0);
  expect(await save(other)).toBe(200);
  expect(entry(yuan, id)).toMatchObject({ text: '甲页改的', topic: '乙页的主题' });
});

test('连着办完两件：两条撤销各带名字，撤哪件回哪件，各自约 8 秒后消失', async ({ yuan, page }) => {
  await yuan.open(page);
  const first = await add(page, { kind: 'todo', text: '寄证明' });
  const second = await add(page, { kind: 'todo', text: '买耳机' });
  await openBook(page);
  await press(page, '返回');
  const group = page.locator('#workspace').getByRole('region', { name: '随记与待办', exact: true });
  const undo = (name: string) => group.getByRole('status').filter({ hasText: `已完成「${name}」` });
  await press(page, '办完 寄证明');
  await press(page, '办完 买耳机');
  await expect(undo('寄证明')).toBeVisible();
  await expect(undo('买耳机')).toBeVisible();
  await undo('寄证明').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(undo('寄证明')).toHaveCount(0);
  await expect(undo('买耳机')).toBeVisible();
  expect([entry(yuan, first).status, entry(yuan, second).status]).toEqual(['live', 'done']);

  await page.waitForTimeout(4000);
  const started = Date.now();
  await press(page, '办完 寄证明');
  await expect(undo('寄证明')).toBeVisible();
  // 先办完的那条先走，后办完的还在。
  await expect(undo('买耳机')).toHaveCount(0, { timeout: 6000 });
  await expect(undo('寄证明')).toBeVisible();
  await expect(undo('寄证明')).toHaveCount(0, { timeout: 10_000 });
  expect(Date.now() - started).toBeGreaterThan(7000);
});

test('撤销没成：说一句为什么，那一行还在，再点就撤回来', async ({ yuan, page }) => {
  await yuan.open(page);
  const id = await add(page, { kind: 'todo', text: '寄证明' });
  await openBook(page);
  await press(page, '返回');
  await press(page, '办完 寄证明');
  const row = page.locator('#workspace').getByRole('status').filter({ hasText: '已完成「寄证明」' });
  await page.route('**/api/notebook', route => route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: '撤销没写进去' } }) : route.continue());
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveText('撤销没写进去');
  expect(entry(yuan, id).status).toBe('done');
  await page.unroute('**/api/notebook');
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(entry(yuan, id).status).toBe('live');
});

test('详情页的完成、重新打开、放弃、改为随记、归档，点了都生效', async ({ yuan, page }) => {
  await yuan.open(page);
  const id = await add(page, { kind: 'todo', text: '寄证明' });
  await openEntry(page, id);
  const heading = (name: string) => expect(page.locator('#workspace .thread-title')).toHaveText(name);
  await press(page, '完成');
  await heading('已完成详情');
  expect(entry(yuan, id).status).toBe('done');
  await press(page, '重新打开');
  await heading('待办详情');
  expect(entry(yuan, id).status).toBe('live');
  await press(page, '放弃');
  await heading('已放弃详情');
  expect(entry(yuan, id).status).toBe('dropped');
  await press(page, '重新打开');
  await press(page, '改为随记');
  await expect.poll(() => entry(yuan, id).kind).toBe('idea');
  await press(page, '归档');
  await heading('已归档详情');
  expect(entry(yuan, id).archived_at).not.toBeNull();
  await press(page, '重新打开');
  await expect.poll(() => entry(yuan, id).archived_at).toBeNull();
});
