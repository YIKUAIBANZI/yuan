import { expect, it } from 'vitest';
import type { PanelSnapshot, PanelRef } from '@yuan/shared';
import { memoryFixture } from './memory-fixture.ts';
import { boardClient, present } from './helpers.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { TaskPanel } from '../src/ledger/task-panel.ts';
import { Ledger } from '../src/ledger/db.ts';

async function fixture() {
  const f = memoryFixture(); const client = await boardClient(f.dataDir,8765,f.send); const tickets = new Tickets(f.ledger);
  const refs = ['甲','乙','丙'].map((title,n): PanelRef => {
    const t = tickets.dispatch(`panel-${n}`,{ title,goal: title,repo: null,worker: 'fake',threadId: 'thr-panel',nodeId: 'test' });
    tickets.setState(t.id,'running',null); tickets.transition(present(tickets.latest(t.id)).id,'starting');tickets.transition(present(tickets.latest(t.id)).id,'running');
    return { kind: 'task',id: t.id };
  });
  const snapshot = async () => { const r = await client('/api/task-panel'); expect(r.status).toBe(200); return await r.json() as PanelSnapshot; };
  const post = (path: string,value: unknown,method='POST') => client(`/api/task-panel${path}`,{ method,headers: { 'content-type': 'application/json' },body: JSON.stringify(value) });
  return { ...f,client,tickets,refs,snapshot,post };
}
it('HTTP：三类条目置顶独立于任务状态；重开账本仍保留',async () => {
  const f = await fixture();const task = present(f.refs[0]);
  f.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','清单','thr-panel','turn','[]','active',1,'2026-12-13','2026-12-13')").run();
  f.ledger.db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,task) VALUES('c','side','旁聊',0,'2026-12-13',1)").run();
  for (const item of [task,{ kind: 'plan',id: 'p' },{ kind: 'conversation',id: 'c' }]) {
    const rev = (await f.snapshot()).rev;
    const r = await f.post(`/items/${item.kind}/${item.id}`,{ expectedRev: rev,pinned: true },'PATCH');
    expect(r.status).toBe(200);
    expect((await r.json() as PanelSnapshot).items).toContainEqual({ ...item,pinned: true,dismissed_at: null });
  }
  expect(f.tickets.get(task.id)?.status).toBe('running');
  const reopened = new Ledger(f.dataDir);
  try { expect(new TaskPanel(reopened,() => []).snapshot()).toMatchObject({ namespace:(await f.snapshot()).namespace,items:expect.any(Array) });expect(new TaskPanel(reopened,() => []).snapshot().items).toHaveLength(3); } finally { reopened.close(); }
  expect((await f.send('http://yuan.localhost:8765/api/task-panel',{ headers: { Host: 'yuan.localhost:8765' } })).status).toBe(401);
});
it('从列表移除：在跑、停着的先停止才行（409）；结束的 8 秒内可撤销，重启后到期只收一次，过期撤销 409',async () => {
  const f = await fixture(); const item = present(f.refs[0]); const now = Date.now();
  const refused = await f.post('/drop',{ item,expectedRev:(await f.snapshot()).rev });
  expect(refused.status).toBe(409);expect(await refused.json()).toMatchObject({ error:'请先停止任务，再从列表移除' });
  f.tickets.setState(item.id,'waiting_user',null);expect((await f.post('/drop',{ item,expectedRev:(await f.snapshot()).rev })).status).toBe(409);
  expect(f.ledger.db.prepare("SELECT count(*) AS n FROM effects WHERE kind='send_cancel'").get()).toEqual({ n: 0 });
  f.tickets.setState(item.id,'ended','failed');
  const panel = new TaskPanel(f.ledger,() => [{ ...item,scope: 'ended' }]);
  let snap = panel.drop(item,panel.snapshot().rev,now); const op = present(snap.drops[0]).op;
  expect(panel.commitDue(now+7999)).toEqual([]);
  expect((await f.post(`/drop/${op}/undo`,{})).status).toBe(200);
  expect(panel.commitDue(now+9000)).toEqual([]);
  snap = panel.drop(item,panel.snapshot().rev,now); const second = present(snap.drops[0]).op;
  const reopened = new Ledger(f.dataDir);
  try {
    const recovered = new TaskPanel(reopened,() => []);expect(recovered.commitDue(now+8000)).toEqual([expect.objectContaining(item)]);
    expect(recovered.commitDue(now+9000)).toEqual([]);
  } finally { reopened.close(); }
  expect((await f.snapshot()).items.find(i => i.id===item.id)?.dismissed_at).not.toBeNull();
  expect((await f.post(`/drop/${second}/undo`,{})).status).toBe(409);
});
it('已经结束的票与清单/旁聊仅隐藏，恢复显示不丢弃分支也不冒充验收',async () => {
  const f = await fixture();const item = present(f.refs[0]);f.tickets.setState(item.id,'ended','done');
  const panel = new TaskPanel(f.ledger,() => [{ ...item,scope: 'ended' }]);
  const snap = panel.drop(item,panel.snapshot().rev,0);panel.commitDue(8000);
  expect(panel.snapshot().items[0]?.dismissed_at).not.toBeNull();
  expect(f.tickets.get(item.id)).toMatchObject({ status: 'ended',outcome: 'done',accepted_at: null,branch_discarded_at: null });
  expect(() => panel.undo(present(snap.drops[0]).op,9000)).toThrow('撤销窗口');
  panel.patch(item,panel.snapshot().rev,{ dismissed_at: null });expect(panel.snapshot().items[0]?.dismissed_at).toBeNull();
});

it('HTTP：非法请求 400、未知实体 409',async () => {
  const f=await fixture();const item=present(f.refs[0]);
  for (const [path,method] of [['/drop','POST'],[`/items/task/${item.id}`,'PATCH']]) {
    for (const body of [null,[],{expectedRev:'bad'},'bad']) expect((await f.post(present(path),body,method)).status).toBe(400);
  }
  expect((await f.post('/items/task/unknown',{expectedRev:(await f.snapshot()).rev,pinned:true},'PATCH')).status).toBe(409);
});
it('置顶清单超过最近五份后仍在任务快照；取消置顶不改清单状态',async () => {
  const f=await fixture();
  f.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('retained','旧清单','thr','turn','[]','done',1,'2026-12-01','2026-12-01')").run();
  expect((await f.post('/items/plan/retained',{expectedRev:(await f.snapshot()).rev,pinned:true},'PATCH')).status).toBe(200);
  for(let n=0;n<6;n++) f.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES(?,?,'thr','turn','[]','done',1,'2026-12-13','2026-12-13')").run(`new-${n}`,`新清单${n}`);
  const response=await f.client('/api/tasks');expect((await response.json() as {plans:{id:string}[]}).plans.map(p=>p.id)).toContain('retained');
  expect((await f.post('/items/plan/retained',{expectedRev:(await f.snapshot()).rev,pinned:false},'PATCH')).status).toBe(200);
  expect(f.ledger.db.prepare("SELECT status FROM plans WHERE id='retained'").get()).toEqual({status:'done'});expect((await (await f.client('/api/tasks')).json() as {plans:{id:string}[]}).plans.map(p=>p.id)).toContain('retained');
});

it('交给 bot 的票照旧只收起；8 秒里又接着做了的工人票不收',async () => {
 const f=await fixture();const worker=present(f.refs[0]);const at=new Date().toISOString();f.tickets.setState(worker.id,'ended','done');
 f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at,bot_id) VALUES('bot-task','bot','bot','running','{}',?,?,'b')").run(at,at);
 const bot:PanelRef={kind:'task',id:'bot-task'};const panel=new TaskPanel(f.ledger,()=>[{...bot,scope:'running'},{...worker,scope:'ended'}]);
 panel.drop(bot,panel.snapshot().rev,0);panel.drop(worker,panel.snapshot().rev,0);
 f.ledger.db.prepare("UPDATE tickets SET status='running',outcome=NULL WHERE id=?").run(worker.id);panel.commitDue(8000);
 expect(panel.snapshot()).toMatchObject({ items:[{ id:bot.id,dismissed_at:expect.any(String) }],drops:[] });
 expect(f.tickets.get(bot.id)?.status).toBe('running');expect(f.tickets.latest(worker.id)?.status).toBe('running');
});
