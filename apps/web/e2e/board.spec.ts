import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { addApproval } from '../../core/src/ledger/inbox.ts';
import { stepEntries } from '../src/task-state.ts';
import { shotTo, visibleText, TICKET, STATUS_EN, openConfig, openSettings, closeSettings, sectionOf, openTaskDetail, seedDoneTask } from './shared.ts';

// 界面线（SPEC 5.6）：主流只有气泡和任务行；任务细节在右侧线程里。截图进本次 Playwright output 目录。
const line = (page: Page, title = '浏览器任务') => page.getByLabel(`工人任务：${title}`, { exact: true });
const thread = (page: Page, title = '浏览器任务') => page.getByRole('region', { name: `任务详情：${title}`, exact: true });
async function openThread(page: Page, title = '浏览器任务') {
  await line(page, title).click();
  await expect(thread(page, title)).toBeVisible({ timeout: 15000 });
  return thread(page, title);
}
const shot = (page: Page, name: string) => shotTo(test.info().outputDir, page, name);
// 右栏：顶栏两个钮切面板（点开着的会收起，所以先看 aria-pressed）。
// 换页的整页过渡还没放完时点不到东西，先等它放完。
const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
const panel = async (page: Page, name: '任务' | '元的资料') => {
  await settle(page);
  const toggle = name === '元的资料' ? page.locator('button.who-main') : page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
};
const tasks = async (page: Page, scope: '今天' | '全部' | '定时' = '今天') => {
  await panel(page, '任务');
  await settle(page);
  const tab = page.locator('#workspace .ws-tabs').getByRole('button', { name: scope, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
};
const profile = async (page: Page, entry?: 'memory') => {
  await panel(page, '元的资料');
  await settle(page);
  await openConfig(page);
  if (entry) {
    await settle(page);
    await page.locator(`#workspace [data-page=${entry}]`).click();
  }
};
// 结束的按天分组在「全部」底下：今天、昨天默认展开，更早默认收着。
const endedRow = async (page: Page, id: string) => {
  await tasks(page, '全部');
  const row = page.locator('#workspace section[data-group]').locator(`[data-row-task="${id}"]`);
  const fold = page.locator('#workspace section[data-group=ended] > h3 button[aria-expanded]');
  if (await fold.count() && await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
  if (!await row.isVisible()) {
    for (const completed of await page.locator('#workspace [data-fold="settled"][aria-expanded="false"]').all()) await completed.click();
  }
  return row;
};
test.describe('M4前 工人额度', () => {
  test.use({ workerScene: 'quota-crash' });
  test('额度卡在线程里显示原时间、等待，可换的只有子 agent，等待后收起且不重试', async ({ page, yuan }) => {
    await yuan.open(page); const id = await yuan.dispatch(page);
    await expect(line(page)).toContainText('工人额度用完，Nov 10 at 3am重置');
    await expect(line(page)).not.toContainText('连接中断');
    const t = await openThread(page);
    const quota = t.locator('[data-inbox-id]').filter({ hasText: '工人额度用完，Nov 10 at 3am重置' });
    await expect(quota).toBeVisible();
    await expect(quota.getByRole('button', { name: '等待', exact: true })).toBeEnabled();
    await expect(quota.getByRole('button', { name: /^换/ })).toHaveText('换给 deepseek');
    await quota.getByRole('button', { name: '等待', exact: true }).click();
    await expect(quota).toHaveCount(0);
    expect(yuan.tickets.get(id)?.status).toBe('waiting_user');
    expect(yuan.ledger.db.prepare('SELECT count(*) AS n FROM assignments WHERE ticket_id=?').get(id)).toEqual({ n: 1 });
  });
});

test('1 发消息可见aria-busy中间态，最后落成同一条消息',async({page,yuan})=>{
  await yuan.open(page);const gate=createGate();
  yuan.llm.plan.push({text:'正在流式回复，最终落盘。',pauseAfterChars:5,gate});
  try{
    await yuan.send(page,'流式验收');
    await expect(page.getByLabel('流式回复',{exact:true})).toHaveAttribute('aria-busy','true',{timeout:15000});
    await expect(page.getByLabel('流式回复',{exact:true})).toContainText('正在流式回',{timeout:15000});
    gate.release();
    await expect(page.getByLabel('流式回复',{exact:true})).toHaveCount(0,{timeout:15000});
    await expect(page.locator('[data-message-id]').filter({hasText:'正在流式回复，最终落盘。'})).toHaveCount(1,{timeout:15000});
  }finally{gate.release();}
});

test('1c 主人只回一句「OK」，元点个 👍：挂在那句下面，不多一个气泡；刷新还在',async({page,yuan})=>{
  await yuan.open(page);
  yuan.llm.plan.push({text:'有事叫我'},{text:'👍'});
  await yuan.send(page,'帮我看下');
  await expect(page.locator('[data-message-id]').filter({hasText:'有事叫我'})).toHaveCount(1);
  const all=page.locator('[data-message-id]');const before=await all.count();
  await yuan.send(page,'OK');
  const mine=page.locator('[data-message-id]').filter({has:page.locator('[data-message-text]',{hasText:/^OK$/})});
  await expect(mine.locator('.msg-reaction')).toHaveText('👍');
  await expect(mine.getByLabel('元回应 👍')).toBeVisible();
  await expect(all).toHaveCount(before+1);
  await page.reload();
  await expect(page.locator('.msg-reaction')).toHaveCount(1);
  await expect(page.locator('[data-message-id] [data-message-text]',{hasText:/^👍$/})).toHaveCount(0);
});

test('1c2 元的回答还在流式时主人插一句「满意」，模型最后只回 👍：回答留着，👍 挂在「满意」下面，步骤行不重复；刷新还在',async({page,yuan})=>{
  await yuan.open(page);
  const gate=createGate();
  yuan.llm.plan.push({text:'三份各有用处，先看 Word 版。',pauseAfterChars:3,gate},{text:'👍'});
  try{
    await yuan.send(page,'这份清单怎么有好几个版本');
    await expect(page.getByLabel('流式回复',{exact:true})).toHaveAttribute('aria-busy','true',{timeout:15000});
    await yuan.send(page,'满意');
  }finally{gate.release();}
  const mine=page.locator('[data-message-id]').filter({has:page.locator('[data-message-text]',{hasText:/^满意$/})});
  const check=async()=>{
    await expect(mine.locator('.msg-reaction')).toHaveText('👍',{timeout:20000});
    await expect(page.locator('article.msg-yuan').filter({hasText:'三份各有用处，先看 Word 版。'})).toHaveCount(1);
    await expect(page.locator('[data-message-id] [data-message-text]',{hasText:/^👍$/})).toHaveCount(0);
    await expect(page.locator('[data-message-text]',{hasText:'三份各有用处'})).toHaveCount(1);
  };
  await check();
  await page.reload();
  await check();
});

test('1b 跑着时补的话并进同一轮，一条回复；任何时候页面上没有排队标记；SSE和刷新均按到达顺序',async({page,yuan})=>{
  await yuan.open(page);
  const first=createGate(), second=createGate();
  yuan.llm.plan.push({text:'第一轮回复',pauseAfterChars:1,gate:first},{text:'第二轮回复',pauseAfterChars:1,gate:second});
  const message=(text:string)=>page.locator('[data-message-id]').filter({has:page.locator('[data-message-text]',{hasText:text})});
  const texts=()=>page.locator('article.msg .msg-text').allTextContents();
  try{
    await yuan.send(page,'第一条排队');
    await expect(page.getByLabel('流式回复',{exact:true})).toBeVisible();
    await yuan.send(page,'第二条排队');
    await yuan.send(page,'第三条排队');
    for(const text of ['第一条排队','第二条排队','第三条排队'])await expect(message(text)).toBeVisible();
    await expect(page.getByText('已发送·排队中')).toHaveCount(0);
    await page.reload();
    for(const text of ['第一条排队','第二条排队','第三条排队'])await expect(message(text)).toBeVisible();
    await expect(page.getByText('已发送·排队中')).toHaveCount(0);
    // 后两句插进正在跑的那一轮（H4），模型再答一次；整轮只落一条回复。
    first.release();
    second.release();
    // 第二轮回复出在后补的话之后：第一轮的回复摆在第二条排队上面，不再并成一个气泡。
    await expect(message('第二轮回复')).toHaveCount(1);
    const live=await texts();
    expect(live.slice(-5)).toEqual(['第一条排队','第一轮回复','第二条排队','第三条排队','第二轮回复']);
    await page.reload();
    await expect(message('第二轮回复')).toHaveCount(1);
    // 刷新后只载入最近一窗：它得和刷新前的末尾那一段逐条相同。
    const reloaded=await texts();
    expect(reloaded).toEqual(live.slice(-reloaded.length));
    await expect(page.getByText('已发送·排队中')).toHaveCount(0);
  }finally{first.release();second.release();}
});

test('2 一次派单主流只一行；点行开线程；线程和输入框补一句都进同一张票；停止措辞跟账本',async({page,yuan})=>{
  await yuan.open(page);const id=await yuan.dispatch(page);
  const log=page.getByRole('log',{name:'对话'});
  await expect(log.locator('[data-task-id]')).toHaveCount(1);
  await expect(line(page)).toHaveAttribute('data-task-id',id);
  // 工人事件不进主流：主流里没有步骤列表。
  await expect(log.locator('[data-event-id]')).toHaveCount(0);
  await shot(page,'A-主界面');
  const t=await openThread(page);
  await expect(t.locator('.thread-status')).toHaveText('进行中',{timeout:15000});
  await expect(t.locator('.thread-sub')).toHaveAttribute('data-tone','run');
  await t.getByRole('textbox',{name:'补充给「浏览器任务」',exact:true}).fill('请继续检查当前文件');
  await t.locator('form.thread-input').getByRole('button',{name:'发送',exact:true}).click();
  const bubble=t.locator('.steer').filter({hasText:'请继续检查当前文件'});
  await expect(bubble).toBeVisible({timeout:15000});
  await expect(bubble.locator('.steer-label')).toHaveText('已采纳',{timeout:20000});
  // 主流输入框挂"→ 任务名"：发出去走同一张票的补一句，不进主聊天。
  await line(page).hover();await page.locator('.taskline-steer').click();
  await expect(page.locator('form.composer .composer-chip')).toContainText('→ 浏览器任务');
  const messages=await page.locator('[data-message-id]').count();
  await yuan.send(page,'再看一下测试');
  await expect(t.locator('.steer').filter({hasText:'再看一下测试'})).toBeVisible({timeout:15000});
  await expect(page.locator('form.composer .composer-chip')).toHaveCount(0);
  expect(await page.locator('[data-message-id]').count()).toBe(messages);
  const steers=yuan.ledger.db.prepare('SELECT ticket_id,text FROM steers ORDER BY created_at').all() as {ticket_id:string;text:string}[];
  expect(steers.map(s=>[s.ticket_id,s.text])).toEqual([[id,'请继续检查当前文件'],[id,'再看一下测试']]);
  await shot(page,'B-任务线程');
  await t.getByRole('button',{name:'更多任务操作'}).click();
  await page.getByRole('menuitem',{name:'停止任务',exact:true}).click();
  await expect(t.locator('.thread-status')).toHaveText('停止请求已记录',{timeout:15000});
  // slow-cancel 的退出确认晚 800ms；确认前不能说已经停了。
  await expect(t.locator('.thread-status')).not.toContainText('已确认停止',{timeout:300});
  expect(yuan.tickets.get(id)?.status).not.toBe('ended');
  await expect(t.locator('.thread-status')).toHaveText('已确认停止',{timeout:15000});
  expect(yuan.tickets.get(id)).toMatchObject({status:'ended',outcome:'cancelled'});
  await page.reload();
  await expect(page.getByRole('log',{name:'对话'}).locator('[data-task-id]')).toHaveCount(1);
});

test.describe('3 TCP断网重连',()=>{
  test.use({workerScene:'stream:80:100:1'});
  test('期间事件恢复完整，主流和线程都没有重复',async({page,yuan})=>{
    await page.addInitScript(()=>{
      const Native=window.EventSource;const seen:number[]=[];
      Object.assign(window,{__yuanEvents:seen});
      window.EventSource=class extends Native{constructor(url:string|URL,init?:EventSourceInit){super(url,init);this.addEventListener('worker.event',event=>{seen.push((JSON.parse((event as MessageEvent<string>).data) as {id:number}).id);});}};
    });
    await yuan.open(page);const id=await yuan.dispatch(page);const t=await openThread(page);
    await expect.poll(()=>(yuan.ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='tool_call'").get() as {n:number}).n,{timeout:15000}).toBeGreaterThanOrEqual(3);
    const before=yuan.tickets.workerEventCursor();yuan.proxy.cut();
    await expect(page.locator('button.who-main .yuan-av')).toHaveAttribute('data-avatar-state','connecting',{timeout:15000});
    await expect.poll(()=>yuan.tickets.workerEventCursor(),{timeout:5000}).toBeGreaterThan(before+8);
    const during=(yuan.ledger.db.prepare("SELECT id FROM worker_events WHERE id>? AND kind='tool_call'").all(before) as {id:number}[]).map(e=>e.id);
    expect(during.length).toBeGreaterThanOrEqual(3);yuan.proxy.restore();
    await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'__yuanEvents') as number[]),{timeout:20000}).toEqual(expect.arrayContaining(during));
    await expect.poll(()=>yuan.tickets.get(id)?.status,{timeout:20000}).toBe('ended');
    await expect(page.getByRole('log',{name:'对话'}).locator('[data-task-id]')).toHaveCount(1);
    const messageIds=await page.locator('[data-message-id]').evaluateAll(es=>es.map(e=>e.getAttribute('data-message-id')));
    expect(new Set(messageIds).size).toBe(messageIds.length);
    // 过程长了先露最近几站；全摊开后，每说一句、动一下手是一站，一站不多一站不少。
    await t.locator('button.trail-more').click();
    const rows=yuan.ledger.db.prepare('SELECT e.id,e.assignment_id,e.kind,e.payload,e.at FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? ORDER BY e.id').all(id) as {id:number;assignment_id:string;kind:string;payload:string;at:string}[];
    const expected=stepEntries(rows).length;expect(expected).toBeGreaterThan(80);
    await expect(t.locator('.trail-node:not([data-tool=said])')).toHaveCount(expected);
    const nodes=await t.locator('.trail-node').evaluateAll(es=>es.map(e=>e.getAttribute('data-node')));
    expect(new Set(nodes).size).toBe(nodes.length);
  });
});

test('4 目录拉历史、聚焦原消息并进入视口；回复这句POST带引文、reply_to和thread_id并显示标题',async({page,yuan})=>{
  await yuan.open(page);
  // 234：任务 tab 不再有"线索"组，目录在记忆 tab。
  await expect(page.locator('.ws-groups').first()).toBeVisible({timeout:15000});
  await expect(page.getByRole('region',{name:'线索',exact:true})).toHaveCount(0);
  await expect(page.getByRole('navigation',{name:'线索目录'})).toHaveCount(0);
  await profile(page,'memory');
  await page.getByRole('region',{name:'线索',exact:true}).getByRole('button',{name:'跳到线索：线索验收',exact:true}).click();
  const original=page.locator('[data-message-id]').filter({hasText:'线索的原消息'});
  await expect(original).toBeFocused({timeout:15000});await expect(original).toBeInViewport({timeout:15000});
  await expect(original.getByLabel('消息所属线索')).toHaveText('线索验收',{timeout:15000});
  const originalId=await original.getAttribute('data-message-id');
  await original.locator('.msg-text').hover();
  await original.getByRole('button',{name:'回复',exact:true}).click();
  await expect(page.locator('form.composer .composer-reply-quote')).toHaveText('线索的原消息');
  yuan.llm.plan.push({text:'沿线索回复'});
  const posted=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/messages'&&request.method()==='POST',{timeout:15000});
  await yuan.send(page,'引用这条线索');const request=await posted;
  expect(request.postDataJSON()).toMatchObject({text:'\n> 线索的原消息\n\n引用这条线索',thread_id:'thr-e2e',reply_to:originalId});
  await expect(page.locator('form.composer .composer-reply')).toHaveCount(0);
  await expect(page.locator('[data-message-id]').filter({hasText:'引用这条线索'}).getByLabel('消息所属线索')).toHaveText('线索验收',{timeout:15000});
});

test('5 待你处理DOM顺序为审批、卡住、提问',async({page,yuan})=>{
  await yuan.open(page);const items=page.locator('#workspace section[data-group=waiting]').locator('[data-inbox-kind]');
  await expect(items).toHaveCount(3,{timeout:15000});
  expect(await items.evaluateAll(elements=>elements.map(e=>e.getAttribute('data-inbox-kind')))).toEqual(['approval','alert','question']);
});

test.describe('6 结果卡与标记完成',()=>{
  test.use({workerScene:'commit-review'});
  test('结果卡 2×2 格点开看依据；权限文件格列清单；点标记为已完成后行首打上勾，刷新仍在，outcome不变',async({page,yuan})=>{
    await yuan.open(page);const id=await yuan.dispatch(page);
    await expect.poll(()=>yuan.tickets.get(id)?.status,{timeout:20000}).toBe('ended');
    // 折叠行和线程头同一个词"做完了"；做完的票不在「等你」里，在已结束里。
    const conclusion=line(page).locator('.taskline-text');
    await expect(conclusion).toHaveText('已交付',{timeout:15000});
    await expect(page.getByRole('region',{name:'待处理',exact:true}).locator(`[data-row-task="${id}"]`)).toHaveCount(0);
    const row=await endedRow(page,id);
    await expect(row).toBeVisible();await expect(row.locator('.ws-row-title')).toHaveText('浏览器任务');
    const t=await openThread(page);
    await expect(t.locator('.thread-status')).toHaveText((await conclusion.textContent())??'');
    const result=t.getByRole('region',{name:'结果',exact:true});
    await expect(result).toBeVisible({timeout:15000});
    for(const label of ['改动','提交','推送','测试','会以你的权限运行的文件'])await expect(result.locator('.fact-label').filter({hasText:new RegExp(`^${label}$`)})).toHaveCount(1);
    // 235：依据块默认全收起（含提交格的"来源 · git log"），点格才展开。
    await expect(result.locator('.fact')).not.toHaveCount(0);
    // 用时这类没有依据可看的格子不是按钮，不算在内。
    expect(await result.locator('button.fact').evaluateAll(cells=>cells.map(c=>c.getAttribute('aria-expanded')))).toEqual(Array((await result.locator('button.fact').count())).fill('false'));
    await expect(result.locator('.fact[data-row="elapsed"] .fact-label')).toHaveText('用时');
    await expect(result.getByRole('button',{name:'验收',exact:true})).toHaveCount(0);
    await expect(result.locator('.fact-evidence')).toHaveCount(0);
    await expect(result).not.toContainText('来源 ·');
    const cell=result.locator('.fact[data-row="commits"]');
    await cell.click();
    await expect(cell).toHaveAttribute('aria-expanded','true');
    await expect(result.locator('.fact-evidence')).toContainText('来源 · git log');
    const perm=result.locator('.fact[data-row="perm"]');
    await expect(perm.locator('.fact-value')).toHaveText(/^\d+ 个文件$/,{timeout:15000});
    await perm.click();
    await expect(result.locator('.fact-evidence')).toContainText('test/review.test.ts');await expect(result.locator('.fact-evidence')).toContainText('package.json');
    await perm.click();
    await expect(result.locator('.fact-evidence')).toHaveCount(0);
    // 产物卡：图标 + 改动统计 + 箭头；没有原始详情（调试开关默认关）。
    await expect(t.locator('.artifact-main')).toContainText(/^改动 · \d+ 个文件/);
    await expect(t.locator('details')).toHaveCount(0);
    // 卡片不能被压缩裁掉底部（toBeVisible 看不出裁切）。
    expect(await result.evaluate(e=>e.scrollHeight<=e.clientHeight+1)).toBe(true);
    await shot(page,'C-结果卡');
    const shown=await visibleText(page);expect(shown).not.toMatch(TICKET);expect(shown).not.toMatch(STATUS_EN);
    const outcome=yuan.tickets.get(id)?.outcome;let acceptedRequests=0;
    page.on('request',request=>{if(new URL(request.url()).pathname.endsWith('/accepted')&&request.method()==='POST')acceptedRequests++;});
    await t.getByRole('button',{name:'标记为已完成',exact:true}).click();
    await expect(t.getByRole('status').filter({hasText:'已完成 ·'})).toBeVisible({timeout:15000});
    await expect(t.getByRole('button',{name:'标记为已完成',exact:true})).toHaveCount(0);
    expect(acceptedRequests).toBe(1);expect(yuan.tickets.get(id)?.outcome).toBe(outcome);
    await t.getByRole('button',{name:'返回任务列表',exact:true}).click();
    const done=await endedRow(page,id);
    await expect(done).toBeVisible({timeout:15000});
    await expect(done.locator('.ws-row-sub')).toHaveText('已完成');
    await expect(page.locator('#workspace').getByRole('button',{name:'标记为已完成',exact:true})).toHaveCount(0);
    await page.reload({timeout:15000});
    await expect(await endedRow(page,id)).toBeVisible({timeout:15000});
    const again=await openThread(page);
    await expect(again.getByRole('status').filter({hasText:'已完成 ·'})).toBeVisible({timeout:15000});
  });
  test('丢弃分支在卡内确认，不弹窗',async({page,yuan})=>{
    await yuan.open(page);const id=await yuan.dispatch(page);
    await expect.poll(()=>yuan.tickets.get(id)?.status,{timeout:20000}).toBe('ended');
    let dialogs=0;page.on('dialog',dialog=>{dialogs++;void dialog.dismiss();});
    const t=await openThread(page);
    await t.getByRole('button',{name:'丢弃分支',exact:true}).click();
    const confirm=t.locator('.artifact-confirm');
    await expect(confirm).toContainText('丢弃这个分支？');
    await confirm.getByRole('button',{name:'取消',exact:true}).click();
    await expect(confirm).toHaveCount(0);expect(yuan.tickets.get(id)?.branch_discarded_at).toBeNull();
    await t.getByRole('button',{name:'丢弃分支',exact:true}).click();
    await t.locator('.artifact-confirm').getByRole('button',{name:'丢弃',exact:true}).click();
    await expect(t.locator('.artifact')).toContainText('分支已丢弃',{timeout:15000});
    expect(yuan.tickets.get(id)?.branch_discarded_at).not.toBeNull();expect(dialogs).toBe(0);
  });
});

test('5b 审批卡在线程里：说清谁要做什么，可批可拒；拒绝走特权接口落账',async({page,yuan})=>{
  await yuan.open(page);await yuan.dispatch(page,'审批卡任务');
  const {ticket_id}=yuan.ledger.db.prepare('SELECT ticket_id FROM assignments LIMIT 1').get() as {ticket_id:string};
  const approval=addApproval(yuan.ledger,ticket_id,'worker_permission',{action:'push',request:{toolCall:{title:'Bash',rawInput:{command:'git push origin yuan/review <img src=x onerror=alert(1)>'}}}});
  await page.reload();
  const t=await openThread(page,'审批卡任务');
  const card=t.locator('[data-inbox-kind=approval]').filter({hasText:'请求推送'});
  // b：任务名 + 一句谁要做什么（推到哪个分支）。
  await expect(card.locator('.inbox-title')).toHaveText('请求推送代码');
  await expect(card.getByLabel('要执行的原始命令')).toHaveText('git push origin yuan/review <img src=x onerror=alert(1)>');
  await expect(card.locator('img')).toHaveCount(0);
  await expect(card.locator('details')).toHaveCount(0);
  // 推送已有执行器，批准钮可点；拒绝仍走特权接口。
  await expect(card.locator('.btn-primary')).toHaveText('批准');
  await expect(card.locator('.btn-primary')).toBeEnabled();
  await expect(card.getByRole('button',{name:'拒绝',exact:true})).toBeEnabled();
  // c：工人还在跑也有待批审批，折叠行和汇报句同一句（截图走查发现过行写"在执行"、汇报写"等你批准"）。
  await expect(page.locator('.taskline-text').filter({hasText:'待批准推送代码'})).toHaveCount(1);
  await expect(page.locator('article.msg-yuan').filter({has:page.locator('.msg-ticket',{hasText:'审批卡任务'})}).locator('[data-message-text]').filter({hasText:/^待批准推送代码。$/}).first()).toBeVisible({timeout:15000});
  await shot(page,'B-审批卡');
  await expect(page.getByRole('log',{name:'对话'})).not.toContainText(/M3|M5|push/);
  await card.getByRole('button',{name:'拒绝',exact:true}).click();
  await expect(card).toHaveCount(0,{timeout:15000});
  const id=typeof approval==='string'?approval:(approval as {id:string}).id;
  expect(yuan.ledger.db.prepare('SELECT status FROM approvals WHERE id=?').get(id)).toEqual({status:'denied'});
});

test('7 深浅两套背景不同；正文、次要字、状态字对比度都至少4.5；界面上没有票号和英文状态词',async({page,yuan})=>{
  await yuan.open(page);await yuan.dispatch(page);await openThread(page);
  const backgrounds:string[]=[];
  for(const scheme of ['light','dark'] as const){
    await page.emulateMedia({colorScheme:scheme});await page.waitForTimeout(500);
    const result=await page.evaluate(()=>{
      const rgba=(color:string)=>{const v=color.match(/[\d.]+/g)?.map(Number);if(!v||v.length<3)throw new Error(`颜色不可读：${color}`);return [v[0]??0,v[1]??0,v[2]??0,v[3]??1] as const;};
      const lum=(c:readonly number[])=>{const l=c.slice(0,3).map(n=>{const s=n/255;return s<=0.04045?s/12.92:((s+0.055)/1.055)**2.4;});return (l[0]??0)*0.2126+(l[1]??0)*0.7152+(l[2]??0)*0.0722;};
      // 背景取最近一层不透明底色；半透明层按不透明处理会偏乐观，所以只认 alpha=1 的层。
      const bg=(el:Element|null):readonly number[]=>{for(let e=el;e;e=e.parentElement){const c=rgba(getComputedStyle(e).backgroundColor);if(c[3]===1)return c;}return rgba(getComputedStyle(document.body).backgroundColor);};
      const out:{selector:string;contrast:number}[]=[];
      for(const selector of ['[data-message-text]','.taskline-name','.taskline-text','.ws-row-title','.ws-group-title','.fact-label','.thread-title','.thread-status','.step-text','.steer-label','.card-note','.chat-time']){
        for(const el of document.querySelectorAll(selector)){
          if(!(el as HTMLElement).offsetParent)continue;
          const a=lum(rgba(getComputedStyle(el).color)),b=lum(bg(el));
          out.push({selector,contrast:(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)});break;
        }
      }
      return {background:getComputedStyle(document.body).backgroundColor,out};
    });
    backgrounds.push(result.background);
    expect(result.out.length).toBeGreaterThanOrEqual(6);
    for(const r of result.out)expect.soft(r.contrast,`${scheme} ${r.selector}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(backgrounds[0]).not.toBe(backgrounds[1]);
  await page.emulateMedia({colorScheme:'light'});
  const texts=[await visibleText(page)];
  await page.getByRole('button',{name:'返回任务列表',exact:true}).click();
  for(const open of [()=>tasks(page),()=>tasks(page,'全部'),()=>tasks(page,'定时'),()=>profile(page),()=>profile(page,'memory')]){
    await open();texts.push(await visibleText(page));
  }
  for(const text of texts){expect(text).not.toMatch(TICKET);expect(text).not.toMatch(STATUS_EN);}
});

test('8 ⌘\\ 开合工作区并记住；窄屏工作区是抽屉，无横向滚动',async({page,yuan})=>{
  await page.setViewportSize({width:1280,height:800});await yuan.open(page);await yuan.dispatch(page);
  const board=page.locator('main.board');
  await expect(board).toHaveAttribute('data-workspace','open');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(board).toHaveAttribute('data-workspace','closed');
  await page.reload();
  await expect(page.locator('main.board')).toHaveAttribute('data-workspace','closed',{timeout:15000});
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(board).toHaveAttribute('data-workspace','open');
  await page.reload();
  await expect(page.locator('main.board')).toHaveAttribute('data-workspace','open',{timeout:15000});
  // 打开的线程也记住。
  await openThread(page);await page.reload();
  await expect(thread(page)).toBeVisible({timeout:15000});

  await page.setViewportSize({width:390,height:844});
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(board).toHaveAttribute('data-workspace','closed');
  await expect(page.locator('#workspace')).toBeHidden();
  await shot(page,'手机-对话');
  await page.locator('.chat-head button.head-toggle[aria-label="任务"]').click();
  await expect(board).toHaveAttribute('data-workspace','open');
  // 抽屉滑入有 .22s 过渡；等落定再量。
  await expect.poll(async()=>{const box=await page.locator('#workspace').boundingBox();return box?[Math.round(box.x),Math.round(box.width)]:null;},{timeout:5000}).toEqual([0,390]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await shot(page,'手机-抽屉');
  await page.locator('#workspace button[aria-label="收起右栏"]').click();
  await expect(board).toHaveAttribute('data-workspace','closed');
});

test('9 资料页有模型；设置里能换外观；记忆页有线索目录',async({page,yuan})=>{
  await yuan.open(page);
  await profile(page);
  const agent=page.locator('#workspace');
  // 名字是个能当场改的输入框。
  await expect(agent.getByLabel('名字',{exact:true})).toHaveValue('元',{timeout:15000});
  // 资料里已没有模型入口：模型在设置大卡的模型分区。
  await expect(agent.locator('[data-page=models]')).toHaveCount(0);
  await openSettings(page,'models');
  const models=sectionOf(page,'models');
  await expect(models).toBeVisible({timeout:15000});
  await expect(models.locator('section.ws-group[aria-label=提供方]')).toBeVisible({timeout:15000});
  await expect(models.locator('section.ws-group[aria-label=提供方]')).toContainText('DeepSeek');
  // 模型页的分工组没有工人。
  await expect(models.locator('section.ws-group[aria-label=分工]').getByText('工人')).toHaveCount(0);
  await closeSettings(page);
  // 阈值组和设置层已取消，不该再出现。
  await expect(agent.getByRole('region',{name:'阈值',exact:true})).toHaveCount(0);
  await expect(agent.getByLabel('设置',{exact:true})).toHaveCount(0);
  await openSettings(page,'general');
  const settings=page.locator('#settings');
  const themes=settings.getByRole('radiogroup',{name:'外观'});
  await expect(themes.getByRole('radio')).toHaveText(['日间','夜间','跟随系统']);
  // 点了就换：夜间套上深色，再点回跟随系统。
  await themes.getByRole('radio',{name:'夜间'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await themes.getByRole('radio',{name:'跟随系统'}).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await shot(page,'设置');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await profile(page,'memory');
  await expect(page.getByRole('region',{name:'线索',exact:true}).getByRole('button',{name:'跳到线索：线索验收',exact:true})).toBeVisible();
  await shot(page,'记忆');
});

/** 往账里放已做完的票和它们的「做完」事实；汇报由 core 自己的定时器生成，同一线索的票并成一条。返回票号。 */
function seedDone(yuan: Yuan, titles: string[], seq: number) {
  const db = yuan.ledger.db; const now = new Date().toISOString();
  return titles.map((title, i) => {
    const id = `t-rep${seq}${i}`;
    db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,origin_thread_id,created_at,updated_at) VALUES (?,?,'g','ended','done','{}','thr-main',?,?)").run(id, title, now, now);
    db.prepare("INSERT INTO sessions (id,worker,node_id,created_at) VALUES (?,'fake','mac',?)").run(`ses-${id}`, now);
    db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'fake','mac','completed')").run(`asg-${id}`, id, `ses-${id}`);
    db.prepare("INSERT OR IGNORE INTO threads (id,title,status,updated_at) VALUES (?,?,'open',?)").run(`thr-${id}`, title, now);
    db.prepare('INSERT INTO report_facts (op_id,ticket_id,category,at) VALUES (?,?,?,?)').run(`ticket:${id}:asg-${id}:ended:done`, id, 'done', Date.now());
    return id;
  });
}
test('9d 汇报底下没有验收和质疑钮；任务列表收下一点就变已完成，刷新仍在', async ({ page, yuan }) => {
  const [a, b] = seedDone(yuan, ['改登录页', '修导出'], 2) as [string, string];
  await yuan.open(page);
  await expect(page.locator('[data-report-ticket]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(验收|质疑)$/ })).toHaveCount(0);

  const rowA = await endedRow(page, a);
  await expect(rowA).toContainText('已交付', { timeout: 20000 });
  await expect(page.locator('#workspace').getByRole('button', { name: '标记为已完成', exact: true })).toHaveCount(2);
  await page.locator('#workspace').locator('li', { has: page.locator(`[data-row-task="${a}"]`) }).getByRole('button', { name: '标记为已完成', exact: true }).click();
  await expect(page.locator('#workspace').getByRole('button', { name: '标记为已完成', exact: true })).toHaveCount(1);
  await expect(await endedRow(page, a)).toContainText('已完成', { timeout: 15000 });
  expect((yuan.ledger.db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get(a) as { accepted_at: string | null }).accepted_at).not.toBeNull();
  expect((yuan.ledger.db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get(b) as { accepted_at: string | null }).accepted_at).toBeNull();
  await page.reload();
  await expect(await endedRow(page, a)).toContainText('已完成', { timeout: 15000 });
  await expect(await endedRow(page, b)).toContainText('已交付');
});

test.describe('6b 任务详情是对话流',()=>{
  test.use({workerScene:'commit-review'});
  test('做完后有一条过程和一段交代，放大成左右两栏；详情头的标记为已完成点了就变已完成，列表行打上勾',async({page,yuan})=>{
    await yuan.open(page);const id=await yuan.dispatch(page);
    await expect.poll(()=>yuan.tickets.get(id)?.status,{timeout:20000}).toBe('ended');
    const t=await openThread(page);
    await expect(t.locator('.handback').filter({hasText:'fake 完成'})).toBeVisible({timeout:15000});
    const trail=t.locator('ol.trail');
    await expect(trail).toHaveCount(1);
    await expect(trail.locator('.trail-title').first()).toHaveText(/README\.md/);
    // 点开一站，再点一步看原始内容；放大后过程在左、内容在右，Esc 缩回来。
    await trail.locator('button.trail-head').first().click();
    await expect(trail.locator('.step-text[data-event-id]')).not.toHaveCount(0);
    await t.getByRole('button',{name:'放大',exact:true}).click();
    await expect(t.locator('.trail-side ol.trail')).toBeVisible();
    await t.locator('.trail-side button.trail-head').first().click();
    await expect(t.locator('.task-main .trail-detail')).toBeVisible();
    await expect(t.locator('.handback')).toBeHidden();
    await t.locator('.trail-home').click();
    await expect(t.locator('.handback')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(t.locator('.trail-side')).toHaveCount(0);
    await t.getByRole('button',{name:'标记为已完成',exact:true}).click();
    await expect(t.getByRole('status').filter({hasText:'已完成 ·'})).toBeVisible({timeout:15000});
    await t.getByRole('button',{name:'返回任务列表',exact:true}).click();
    const row=await endedRow(page,id);
    await expect(row).toContainText('已完成',{timeout:15000});
    await expect(page.locator('#workspace').getByRole('button',{name:'标记为已完成',exact:true})).toHaveCount(0);
  });
});

test('10 任务详情的文件：关键文档一张缩略卡，文件夹钮写目录名和个数，点开文档进预览',async({page,yuan})=>{
  const id=seedDoneTask(yuan,'整理调研',[['out-1','产出库验收.md','# 产出库验收\n'],['out-2','中间.py','print(1)\n']]);
  await yuan.open(page);
  await openTaskDetail(page,id);
  const ws=page.locator('#workspace');
  await expect(ws.locator('button.doc-card')).toHaveCount(1);
  const card=ws.locator('button.doc-card[data-row-file=out-1]');
  await expect(card).toContainText('产出库验收.md');
  await expect(ws.locator('button.folder-btn')).toContainText('整理调研');
  await expect(ws.locator('button.folder-btn')).toContainText('2 个文件');
  await expect(ws.locator('button.out-row')).toHaveCount(0);
  await card.click();
  await expect(page.locator('section.file-preview[aria-label="产出库验收.md"]')).toBeVisible();
});

test('11 输入框：拼音选词的回车（keyCode 229）不发送，普通回车发送',async({page,yuan})=>{
  await yuan.open(page);
  const box=page.locator('textarea.composer-input');
  await box.fill('选词中');
  await box.dispatchEvent('keydown',{key:'Enter',keyCode:229});
  await page.waitForTimeout(300);
  await expect(box).toHaveValue('选词中');
  await expect(page.locator('[data-message-text]',{hasText:'选词中'})).toHaveCount(0);
  await box.press('Enter');
  await expect(box).toHaveValue('');
  await expect(page.locator('[data-message-text]',{hasText:'选词中'})).toHaveCount(1);
});

test('12 输入框：添加文件挂成一行、能移除；拖进窗口也挂上；带着文件能发出去；语音钮',async({page,yuan})=>{
  await yuan.open(page);
  const bar=page.locator('.composer .bar');
  const chips=page.locator('ul.composer-files li.composer-file');
  const err=page.locator('p.form-error[role=alert]');
  const mic=page.getByRole('button',{name:'语音输入',exact:true});
  // 没字没文件：右边是语音钮。
  await expect(mic).toBeVisible();
  await mic.click();
  await expect(err).toHaveText('语音输入需要在 Mac 桌面端使用');
  // 选文件。
  await page.locator('input[type=file][multiple]').setInputFiles({name:'报告.txt',mimeType:'text/plain',buffer:Buffer.from('hello')});
  await expect(chips).toHaveCount(1);
  await expect(chips.locator('.composer-file-name')).toHaveText('报告.txt');
  await expect(chips.locator('.composer-file-size')).not.toHaveText('');
  // 有文件就出发送钮，话筒挪到旁边还在。
  await expect(page.locator('form.composer').getByRole('button',{name:'发送',exact:true})).toBeVisible();
  await expect(mic).toBeVisible();
  // 拖文件进窗口：条上带 data-drop，放下后挂上去。
  const dt=await page.evaluateHandle(()=>{const d=new DataTransfer();d.items.add(new File(['x'],'拖来的.md',{type:'text/markdown'}));return d;});
  await page.dispatchEvent('main.board','dragenter',{dataTransfer:dt});
  await expect(bar).toHaveAttribute('data-drop','');
  await page.dispatchEvent('main.board','dragover',{dataTransfer:dt});
  await page.dispatchEvent('main.board','drop',{dataTransfer:dt});
  await expect(bar).not.toHaveAttribute('data-drop');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1).locator('.composer-file-name')).toHaveText('拖来的.md');
  // 移除一个，剩下的不打字直接发：输入框清空，那条气泡里是文件卡。
  await page.getByRole('button',{name:'移除报告.txt',exact:true}).click();
  await expect(chips).toHaveCount(1);
  await page.locator('form.composer').getByRole('button',{name:'发送',exact:true}).click();
  await expect(chips).toHaveCount(0);
  await expect(err).toHaveCount(0);
  await expect(page.locator('article.msg-banz .file-card',{hasText:'拖来的.md'})).toBeVisible();
  await expect(mic).toBeVisible();
});

test('13 元在跑时没字是停钮，写了字换成发送，清空换回停；点停 core 收下',async({page,yuan})=>{
  await yuan.open(page);
  const gate=createGate();
  yuan.llm.plan.push({text:'慢慢回复',pauseAfterChars:1,gate});
  try{
    await yuan.send(page,'开始');
    const form=page.locator('form.composer');
    await expect(form.locator('button.composer-stop')).toBeVisible();
    await expect(form.getByRole('button',{name:'发送',exact:true})).toHaveCount(0);
    await page.locator('textarea.composer-input').fill('再补一句');
    await expect(form.getByRole('button',{name:'发送',exact:true})).toBeVisible();
    await expect(form.locator('button.composer-stop')).toHaveCount(0);
    await page.locator('textarea.composer-input').fill('');
    await expect(form.locator('button.composer-stop')).toBeVisible();
    await expect(form.getByRole('button',{name:'发送',exact:true})).toHaveCount(0);
    // 停是没正文的写请求，core 要收下：少了 JSON 头会被 415 拒掉，钮点了没反应。
    const [stopped]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/agent/stop')),form.locator('button.composer-stop').click()]);
    expect(stopped.status()).toBe(200);
  }finally{gate.release();}
});

test('14 左栏收起后：指针在侧栏钮上停一下才滑出，移开收回，划过不滑出；左边缘不触发',async({page,yuan})=>{
  await yuan.open(page);
  const board=page.locator('main.board');
  await page.getByRole('button',{name:'收起侧边栏',exact:true}).click();
  await expect(board).toHaveAttribute('data-side','collapsed');
  const {width,height}=page.viewportSize() ?? {width:1280,height:720};
  // 对话栏 320ms 滑过去，钮跟着动，慢机器上还会晚点才开始滑：没停在钮上就照新位置再移一次。
  const expand=page.getByRole('button',{name:'展开侧边栏',exact:true});
  let x=0,y=0;
  await expect(async()=>{
    const at=await expand.boundingBox();
    if(!at)throw new Error('没有侧栏钮');
    x=at.x+at.width/2;y=at.y+at.height/2;
    await page.mouse.move(width/2,height/2);
    await page.mouse.move(x,y);
    await expect(board).toHaveAttribute('data-side','peek',{timeout:1500});
  }).toPass({timeout:15000});
  await page.mouse.move(width/2,height/2);
  await expect(board).toHaveAttribute('data-side','collapsed');
  // 划过：钮上一掠而过直接到对话区，不该滑出。
  await page.mouse.move(x,y);
  await page.mouse.move(width/2,height/2);
  await page.waitForTimeout(400);
  await expect(board).toHaveAttribute('data-side','collapsed');
  // 左边缘停着也不滑出：鼠标往左划出窗口时不会把它带出来。
  await page.mouse.move(2,height/2);
  await page.waitForTimeout(400);
  await expect(board).toHaveAttribute('data-side','collapsed');
});

test('15 消息旁的钮和时间：元的在气泡右边，自己的时间在气泡左边，都不伸到下一条里',async({page,yuan})=>{
  await page.setViewportSize({width:1440,height:900});
  await yuan.open(page);
  const replies=page.locator('article.msg-yuan:has(.msg-bar)');
  // 历史里就有元的话：先数清，等第一句真回了再发第二句，不然会少数一条。
  await expect(replies.first()).toBeAttached({timeout:15000});
  const n=await replies.count()+1;
  await yuan.send(page,'第一句');
  await expect(replies).toHaveCount(n,{timeout:15000});
  await yuan.send(page,'第二句');
  await expect(replies).toHaveCount(n+1,{timeout:15000});
  const box=async(l:ReturnType<Page['locator']>)=>{const b=await l.boundingBox();if(!b)throw new Error('no box');return b;};
  // 元的第一条：后面还有别的消息。
  const yuanMsg=replies.nth(n-1);
  const text=yuanMsg.locator('.msg-text');
  await text.hover();
  const rate=yuanMsg.getByRole('button',{name:'回应',exact:true});
  const when=yuanMsg.locator('time.msg-when');
  await expect(rate).toBeVisible();
  await expect(when).toBeVisible();
  await expect(when).toHaveText(/^\d{2}:\d{2}$/);
  await page.waitForTimeout(500);
  const t=await box(text);
  for(const el of [rate,when]){
    const b=await box(el);
    expect(b.x).toBeGreaterThanOrEqual(t.x+t.width-0.5);
    expect(b.y).toBeGreaterThanOrEqual(t.y-0.5);
    expect(b.y+b.height).toBeLessThanOrEqual(t.y+t.height+0.5);
  }
  // 自己的消息：时间在气泡左边。
  const mine=page.locator('article.msg-banz').filter({hasText:'第二句'});
  const mt=mine.locator('.msg-text');
  await mt.hover();
  const mwhen=mine.locator('time.msg-when');
  await expect(mwhen).toBeVisible();
  await page.waitForTimeout(500);
  const m=await box(mt);const w=await box(mwhen);
  expect(w.x+w.width).toBeLessThanOrEqual(m.x+0.5);
  expect(w.y).toBeGreaterThanOrEqual(m.y-0.5);
  expect(w.y+w.height).toBeLessThanOrEqual(m.y+m.height+0.5);
});

test('16 同一页在右栏只叠一层：任务行连点几次，返回一次就回到列表；从任务点开的页里再点任务行，退回任务页',async({page,yuan})=>{
  await yuan.open(page);await yuan.dispatch(page);
  const t=await openThread(page);
  for(let i=0;i<3;i++){await settle(page);await line(page).click();}
  await settle(page);
  await t.getByRole('button',{name:'返回任务列表',exact:true}).click();
  await expect(t).toHaveCount(0);
  await expect(page.locator('#workspace .ws-tabs')).toBeVisible();
  const stack=()=>page.evaluate(()=>(JSON.parse(localStorage.getItem('yuan.route') as string) as {stack:unknown[]}).stack.length);
  expect(await stack()).toBe(0);
  // 任务页上面压着别的页时再点任务行：退回任务页，不是再叠一层。
  await openThread(page);
  await page.evaluate(()=>{const r=JSON.parse(localStorage.getItem('yuan.route') as string);r.stack.push({kind:'channels'});localStorage.setItem('yuan.route',JSON.stringify(r));});
  await page.reload();
  await expect(thread(page)).toHaveCount(0);
  await line(page).click();
  await expect(thread(page)).toBeVisible();
  expect(await stack()).toBe(1);
});

test.describe('17 任务详情的滚动',()=>{
  // 默认的假工人只出一步，内容撑不满一屏；原先能过是碰巧赶上「展开全部」闪现的那一下。换成步骤真的一条条进来。
  // 工人一直在出事件（间隔比对话流的取数间隔短）时，详情也得跟着长。
  test.use({workerScene:'stream:150:400:1'});
  test('打开落在最底下；往上翻了就不再被拉回去',async({page,yuan})=>{
    await yuan.open(page);await yuan.dispatch(page);
    const t=await openThread(page);
    // 矮窗口里任务行被输入区盖住点不到；先打开再压矮。
    await page.setViewportSize({width:1280,height:300});
    const body=t.locator('.thread-body');
    // 步骤一条条进来，内容比一屏长；一直贴着底。
    await expect.poll(()=>body.evaluate(el=>el.scrollHeight-el.clientHeight),{timeout:20000}).toBeGreaterThan(40);
    await expect.poll(()=>body.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(2);
    // 像人一样用滚轮往上翻：直接改 scrollTop 的话，滚动事件要到下一帧才到，中间来一次重画就被当成还贴着底拉回去。
    await body.hover();
    await page.mouse.wheel(0,-5000);
    await expect.poll(()=>body.evaluate(el=>el.scrollTop)).toBe(0);
    await t.locator('form.thread-input .bar-input').fill('再看一眼');
    await t.locator('form.thread-input').getByRole('button',{name:'发送',exact:true}).click();
    await expect(t.locator('.steer').filter({hasText:'再看一眼'})).toBeVisible({timeout:15000});
    expect(await body.evaluate(el=>el.scrollTop)).toBe(0);
  });
});
