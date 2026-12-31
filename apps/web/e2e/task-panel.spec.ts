import type { Page } from '@playwright/test';
import { test,expect, type Yuan } from './fixture.ts';
import { insertConv } from '../../core/src/conversations/store.ts';
import { present } from '../../core/test/helpers.ts';

const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
function seed(yuan: Yuan) {
  const tasks = ['面板甲','面板乙','面板丙'].map((title,n) => {
    const t = yuan.tickets.dispatch(`panel-e2e-${n}`,{ title,goal:title,repo:null,worker:'claude-code',threadId:'thr-main',nodeId:'test' });
    const a = present(yuan.tickets.latest(t.id));
    yuan.tickets.setState(t.id,'running',null);yuan.tickets.transition(a.id,'starting');yuan.tickets.transition(a.id,'running');yuan.tickets.transition(a.id,'completed');
    yuan.tickets.event(a.id,'stop',{ status:'completed',reason:'end_turn' });yuan.tickets.setState(t.id,'waiting_user',null);
    yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(t.id);
    return t.id;
  });
  return tasks;
}
async function open(page:Page,yuan:Yuan) {
  await yuan.open(page);await settle(page);
  const toggle=page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed')!=='true') await toggle.click();await settle(page);
  await expect(page.locator('[data-panel-item]').first()).toBeVisible();await page.evaluate(() => document.fonts.ready);
}
const row=(page:Page,id:string,kind='task')=>page.locator(`[data-panel-item="${kind}:${id}"]`);

test('右键同步拦默认菜单；行上没有 ⋯，菜单键给同一动作；错误可重试；从列表移除 8 秒内能撤销、刷新仍在',async({page,yuan})=>{
  const [id,done]=seed(yuan);const taskId=present(id),ended=present(done);yuan.tickets.setState(ended,'ended','done');await open(page,yuan);const item=row(page,taskId);
  await expect(item.getByRole('button',{name:'标记为已完成',exact:true})).toBeVisible();
  const prevented=await item.evaluate(el=>!el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:1260,clientY:780})));
  expect(prevented).toBe(true);const menu=page.getByRole('menu',{name:'任务操作'});await expect(menu).toBeVisible();
  const labels=await menu.getByRole('menuitem').allTextContents();expect(labels).toEqual(['标记为已完成','更换工人','补充说明…','置顶','停止任务']);
  expect(await menu.getByRole('menuitem',{name:'停止任务',exact:true}).getAttribute('data-danger')).toBe('true');
  const box=present(await menu.boundingBox());expect(box.x+box.width).toBeLessThanOrEqual(1280);expect(box.y+box.height).toBeLessThanOrEqual(800);
  await page.keyboard.press('Escape');await item.hover();await expect(item.getByRole('button',{name:'更多任务操作'})).toHaveCount(0);
  // 请求发出去那一刻才改版本：早改的话 core 会先把新版本推给看板，就撞不上了。
  await page.route('**/api/task-panel/items/**',route=>{yuan.ledger.db.prepare('UPDATE task_panel_state SET rev=rev+1').run();return route.continue();},{times:1});
  await item.click({button:'right'});
  await menu.getByRole('menuitem',{name:'置顶',exact:true}).click();await expect(menu.getByRole('alert')).toContainText('面板已变化');
  await menu.getByRole('menuitem',{name:'置顶',exact:true}).click();await expect(page.locator('[data-group="pinned"]')).toBeVisible();
  const gone=row(page,ended);await gone.locator('[data-row-task]').focus();await page.keyboard.press('Shift+F10');await expect(menu).toBeVisible();
  await page.keyboard.press('End');await expect(menu.getByRole('menuitem',{name:'从列表移除',exact:true})).toBeFocused();
  await page.keyboard.press('Enter');await expect(gone.getByRole('button',{name:'撤销',exact:true})).toBeVisible();
  await page.reload();await settle(page);
  await row(page,ended).getByRole('button',{name:'撤销',exact:true}).click();await expect(row(page,ended).getByRole('button',{name:'撤销',exact:true})).toHaveCount(0);
  expect(yuan.tickets.get(ended)?.status).toBe('ended');
});

test('任务、清单、任务旁聊均能置顶；置顶在最上且普通区去重，刷新保留',async({page,yuan})=>{
  const [taskId]=seed(yuan);const at=new Date().toISOString();
  yuan.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('panel-plan','面板清单','thr-main','turn','[]','active',1,?,?)").run(at,at);
  yuan.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,updated_at) VALUES('ps','panel-plan','s',0,'进行中的步骤','完成','{}','[]','running',?)").run(at);
  const conv=insertConv(yuan.ledger.db,{kind:'side',parent:'main',task:'面板旁聊',at});await open(page,yuan);
  for(const [kind,id] of [['task',present(taskId)],['plan','panel-plan'],['conversation',conv.id]]) {
    const item=row(page,present(id),kind);
    await item.click({button:'right'});await page.getByRole('menuitem',{name:'置顶',exact:true}).click();
    await expect(page.locator('[data-group="pinned"]').locator(`[data-panel-item="${kind}:${id}"]`)).toBeVisible();
  }
  const groups=page.locator('.task-groups > section');await expect(groups.first()).toHaveAttribute('data-group','pinned');
  await expect(page.locator('[data-group="pinned"] [data-panel-item]')).toHaveCount(3);await expect(row(page,present(taskId))).toHaveCount(1);
  await page.locator('[data-plan-fold="panel-plan"]').click();await expect(page.locator('[data-plan-fold="panel-plan"]')).toHaveAttribute('aria-expanded','false');
  await page.locator(`[data-row-task="${taskId}"]`).click();await settle(page);await page.getByRole('button',{name:'返回任务列表'}).click();await settle(page);
  await expect(page.locator('[data-plan-fold="panel-plan"]')).toHaveAttribute('aria-expanded','false');
  await page.reload();await settle(page);await expect(page.locator('[data-group="pinned"] [data-panel-item]')).toHaveCount(3);await expect(page.locator('[data-plan-fold="panel-plan"]')).toHaveAttribute('aria-expanded','false');
});

test('全部各日桶已完成默认收起；进详情再返回、切页、刷新保留折叠',async({page,yuan})=>{
  const [a,b,c]=seed(yuan);const now=Date.now();
  for(const [id,age] of [[a,0],[b,1],[c,3]] as const) {
    const at=new Date(now-age*86400000).toISOString();yuan.tickets.setState(present(id),'ended','done');
    yuan.ledger.db.prepare('UPDATE tickets SET accepted_at=?,updated_at=? WHERE id=?').run(at,at,id);
    yuan.ledger.db.prepare('UPDATE worker_events SET at=? WHERE assignment_id=?').run(at,present(yuan.tickets.latest(present(id))).id);
  }
  // 留一张做完待收下的任务，详情入口不能被已完成折叠吞掉。
  const extra=seedExtra(yuan);await open(page,yuan);
  await page.getByRole('button',{name:'全部',exact:true}).click();await settle(page);
  await page.locator('[data-group="ended"] > h3 button').click();
  await expect(page.locator('[data-fold="settled"]')).toHaveCount(3);
  for(const fold of await page.locator('[data-fold="settled"]').all()) await expect(fold).toHaveAttribute('aria-expanded','false');
  const today=page.locator('[data-group="today"]');await today.locator('[data-fold="settled"]').click();
  await page.locator('[data-group="yesterday"] > h3 button').click();
  await page.locator(`[data-row-task="${extra}"]`).click();await settle(page);await page.getByRole('button',{name:'返回任务列表'}).click();await settle(page);
  await expect(today.locator('[data-fold="settled"]')).toHaveAttribute('aria-expanded','true');await expect(page.locator('[data-group="yesterday"] > h3 button')).toHaveAttribute('aria-expanded','false');
  await page.reload();await settle(page);await expect(today.locator('[data-fold="settled"]')).toHaveAttribute('aria-expanded','true');await expect(page.locator('[data-group="yesterday"] > h3 button')).toHaveAttribute('aria-expanded','false');
  const url=page.url();const reopened=await page.context().newPage();await page.close();await reopened.goto(url);await expect(reopened.locator('[data-group="today"] [data-fold="settled"]')).toHaveAttribute('aria-expanded','true');await expect(reopened.locator('[data-group="yesterday"] > h3 button')).toHaveAttribute('aria-expanded','false');await reopened.close();
});
function seedExtra(yuan:Yuan) {
  const t=yuan.tickets.dispatch('panel-extra',{title:'待验收',goal:'待验收',repo:null,worker:'claude-code',threadId:'thr-main',nodeId:'test'});
  const a=present(yuan.tickets.latest(t.id));yuan.tickets.transition(a.id,'starting');yuan.tickets.transition(a.id,'running');yuan.tickets.transition(a.id,'completed');yuan.tickets.event(a.id,'stop',{status:'completed',reason:'end_turn'});yuan.tickets.setState(t.id,'ended','done');
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE json_extract(payload,'$.ticketId')=?").run(t.id);return t.id;
}

test('交付了的行首是空心勾，20px，竖直居中在整行上',async({page,yuan})=>{
  const id=seedExtra(yuan);await open(page,yuan);const item=row(page,id);
  const mark=item.locator('button.row-check > .mark-review');await expect(mark).toBeVisible();
  await expect.poll(()=>item.locator('.task-pair').evaluate(pair=>{
    const line=(pair.querySelector('.task-row') as Element).getBoundingClientRect();const m=(pair.querySelector('.row-check > .mark') as Element).getBoundingClientRect();
    return [m.width,m.height,Math.abs((m.top+m.bottom)/2-(line.top+line.bottom)/2)<=1];
  })).toEqual([20,20,true]);
});

test('置顶进置顶区；到期隐藏经 core 提交且能恢复',async({page,yuan})=>{
  const [a,b,c]=seed(yuan);yuan.tickets.setState(present(c),'ended','done');await open(page,yuan);
  const pinned=page.locator('[data-group="pinned"] [data-panel-item]');
  for(const [index,id] of [a,b].entries()) {
    await row(page,present(id)).click({button:'right'});await page.getByRole('menuitem',{name:'置顶',exact:true}).click();
    // 菜单点击返回时 PATCH / SSE 可能还没渲染，先确认两张确实进了置顶区。
    await expect(pinned).toHaveCount(index+1);
  }
  const item=row(page,present(c));
  await item.click({button:'right'});await page.getByRole('menuitem',{name:'从列表移除',exact:true}).click();await expect(item.getByRole('button',{name:'撤销',exact:true})).toBeVisible();
  // 单测精确覆盖 8 秒边界；这里把临时账本操作调到期，验证真正的 core 循环和 SSE。
  yuan.ledger.db.prepare("UPDATE task_panel_drop_ops SET due_at=0 WHERE item_id=? AND state='pending'").run(c);
  await expect(item).toHaveCount(0);await page.locator('[data-group="hidden"] > h3 button').click();await page.getByRole('button',{name:'恢复显示',exact:true}).click();
  await expect(row(page,present(c))).toBeVisible();expect(yuan.tickets.get(present(c))?.accepted_at).toBeNull();
});

test('停下的清单：继续把停的那步接回已有的接手单、清单回到进行中；清单页底下给元发消息，对话里挂这份清单',async({page,yuan})=>{
  const [failed,taken]=seed(yuan);const at=new Date().toISOString();
  yuan.tickets.setState(present(failed),'ended','failed');yuan.tickets.setState(present(taken),'running',null);
  yuan.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.continue_from',json(?)) WHERE id=?").run(JSON.stringify({ ticket_id:failed,title:'面板甲',worker:'claude-code',reason:'502' }),taken);
  yuan.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,stop_reason,rev,created_at,updated_at) VALUES('stop-plan','三步接力','thr-main','turn','[]','stopped','stopped',1,?,?)").run(at,at);
  yuan.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,note,updated_at) VALUES('stop-plan:s','stop-plan','s',0,'预研','报告','{}','[]','stopped',?,'上游 502',?)").run(failed,at);
  yuan.ledger.db.prepare("INSERT INTO plan_revisions(op_id,plan_id,rev,turn_id,reason,diff,at) VALUES('stop-plan-1','stop-plan',1,'turn',NULL,'{}',?)").run(at);
  await open(page,yuan);const item=row(page,'stop-plan','plan');
  await expect(item).toContainText('已停下');
  await item.click({button:'right'});const menu=page.getByRole('menu',{name:'任务操作'});
  await menu.getByRole('menuitem',{name:'继续',exact:true}).click();await expect(menu).toHaveCount(0);
  await expect.poll(() => yuan.ledger.db.prepare("SELECT status,ticket_id FROM plan_steps WHERE id='stop-plan:s'").get()).toEqual({ status:'running',ticket_id:taken });
  await expect(page.locator('[data-group="running"] [data-row-plan="stop-plan"]')).toBeVisible();
  await page.locator('[data-row-plan="stop-plan"]').click();await settle(page);
  yuan.llm.plan.push({ text:'好。' });
  const say=page.locator('.plan-page').getByLabel('给元发消息');await say.fill('第三步换成 Opus 做');await say.press('Enter');
  const bubble=page.locator('article.msg-banz').filter({ has: page.locator('.msg-about') }).last();
  await expect(bubble.locator('.msg-about')).toHaveText('三步接力');
  await expect(bubble.locator('[data-message-text]')).toHaveText('第三步换成 Opus 做');
  await expect.poll(() => (yuan.ledger.db.prepare("SELECT body FROM inbound WHERE body LIKE '关于清单%'").get() as { body: string } | undefined)?.body).toBe('关于清单「三步接力」：第三步换成 Opus 做');
});

test('清单里的任务详情头：清单名再长也不压到按钮，第几步一直看得见，按钮和收起钮一样高',async({page,yuan})=>{
  const [first,second]=seed(yuan);const at=new Date().toISOString();const id=present(second);yuan.tickets.setState(id,'running',null);
  yuan.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.continue_from',json(?)) WHERE id=?").run(JSON.stringify({ ticket_id:first,title:'面板甲',worker:'claude-code',reason:'核实没过：tests_prove 没有跑到新增的三条、截图和说明对不上，工人说要重装依赖' }),id);
  yuan.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('long-plan','官网 v4：调研总结 UI Skill 并融合 A/B 重做，再把公开前两处文案收口、补上仓库入口','thr-main','turn','[]','active',1,?,?)").run(at,at);
  const step=yuan.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES(?,'long-plan',?,?,?,'完成','{}','[]',?,?,?)");
  step.run('long-1','a',0,'调研','passed',first,at);step.run('long-2','b',1,'重做','running',id,at);
  await open(page,yuan);await page.locator(`[data-row-task="${id}"]`).click();await settle(page);
  const head=page.locator('.task-page .thread-head');const plan=head.locator('.thread-plan');
  await expect(plan.locator('.thread-plan-step')).toContainText('第 2 步');
  const check=async()=>{
    const boxes=await head.evaluate(el=>{
      const box=(e:Element)=>{const r=e.getBoundingClientRect();return{l:r.left,r:r.right,mid:(r.top+r.bottom)/2,top:r.top,bottom:r.bottom};};
      return{head:box(el),heading:box(el.querySelector('.thread-heading') as Element),step:box(el.querySelector('.thread-plan-step') as Element),rows:[...(el.querySelector('.thread-heading') as Element).children].map(box),
        icons:[...el.querySelectorAll(':scope > .icon-btn, :scope > :not(.thread-heading) .icon-btn')].map(box),close:box(document.querySelector('.ws-close') as Element)};
    });
    for(const r of [...boxes.rows,boxes.step]){expect(r.r).toBeLessThanOrEqual(boxes.heading.r+.5);expect(r.top).toBeGreaterThanOrEqual(boxes.head.top);expect(r.bottom).toBeLessThanOrEqual(boxes.head.bottom);}
    for(const i of boxes.icons) expect(Math.abs(i.mid-boxes.close.mid)).toBeLessThan(1);
  };
  await check();
  const over=page.locator('.task-page .handover');await expect(over).toContainText('接手');
  expect(await over.evaluate(el=>[...el.children].every(c=>c.scrollWidth<=c.clientWidth+1||getComputedStyle(c).display==='inline')&&el.scrollWidth<=el.clientWidth)).toBe(true);
  await head.getByRole('button',{name:'放大'}).click();await settle(page);await check();
  await head.getByRole('button',{name:'缩小'}).click();await settle(page);
  await plan.click();await expect(page.locator('section.plan-page')).toBeVisible();
});

test('汇报气泡上面的任务签：对话栏窄、名字长，只省略名字，状态留在签里不折行',async({page,yuan})=>{
  const ids=seed(yuan);
  await page.setViewportSize({width:1000,height:695});
  await page.addInitScript(()=>localStorage.setItem('yuan.ws-width','400'));
  // 只看排版：把两张票挂到最后一句元的话上。
  await page.route(/\/api\/messages(\?|$)/,async route=>{
    if(route.request().method()!=='GET') return route.fallback();
    const response=await route.fetch();const body=await response.json() as {messages:{type:string;report_tickets?:unknown}[]};
    const last=body.messages.findLast(m=>m.type==='assistant_message');
    if(last) last.report_tickets=ids.slice(0,2).map(id=>({id,title:'部署 yuan 官网 v4 到 Cloudflare Pages 并绑定 yuannn.com 和 www',state:'awaiting'}));
    return route.fulfill({response,json:body});
  });
  await open(page,yuan);
  const tags=page.locator('.chat-column button.msg-ticket');await expect(tags).toHaveCount(2);
  for(const tag of await tags.all()) expect(await tag.evaluate(el=>{
    const box=el.getBoundingClientRect();const word=el.lastElementChild as HTMLElement;const range=document.createRange();range.selectNodeContents(word);
    const title=el.querySelector('.msg-ticket-title') as HTMLElement;const r=range.getBoundingClientRect();
    return {lines:new Set([...range.getClientRects()].map(x=>Math.round(x.top))).size,inside:r.right<=box.right&&r.top>=box.top&&r.bottom<=box.bottom,cut:title.scrollWidth>title.clientWidth,word:(word.textContent??'').length>1};
  })).toEqual({lines:1,inside:true,cut:true,word:true});
});
