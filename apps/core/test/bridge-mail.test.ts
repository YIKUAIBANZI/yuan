import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgePath,bridgeTools,mountBridge,reviewNext } from '../src/agent-bridge/desk.ts';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import { dispatchMail, notification, relayAnswer, type Transport } from '../src/agent-bridge/transport.ts';
import { type Delivery,packet } from '../src/agent-bridge/delivery.ts';
import { fileURLToPath } from 'node:url';
import { dir, dots, mailRig, muse, post, quiet, required, say, state, task } from './bridge-mail-rig.ts';

test('两端配对、直聊、派活确认和自主投递、回执验收互相独立',async()=>{
  const root=dir();
  const app=new Hono();
  mountBridge(app,root,()=>true);
  const db=openMailbox(bridgePath(root));
  const sent:Delivery[]=[];
  let live:Delivery|undefined,reply:string|null=null;
  const io:Transport={...quiet,send:async m=>{sent.push(m);},relay:async(op,m)=>{
    if(m.provider!=='muse')return {};
    if(op==='publish')live=m;
    if(op==='revoke'){live=undefined;reply=null;}
    return {reply};
  }};
  const run=()=>dispatchMail(root,io);
  const q=db.delivery;
  try{
    await post(app,'',{provider:'muse',key:randomUUID(),text:'旧留言'});
    expect((await post(app,'/connect',{...dots,address:muse.address})).status).toBe(400);
    for(const config of [dots,muse])expect((await post(app,'/connect',config)).status).toBe(200);
    await run();
    expect(sent).toHaveLength(2);
    const probe=required(q.inbox()[0]);
    expect(q.finish('muse',probe.message_id,probe.text)).toBe(false);
    expect(q.finish('dots',probe.message_id,probe.text)).toBe(true);
    reply=required(live).text;
    await run();
    expect(db.contact('muse').state).toBe('verified');
    expect(db.history('muse')).toHaveLength(1);
    expect(q.active('muse')).toBeUndefined();
    const connection=q.contact('dots')?.connection;
    const key=randomUUID();
    expect((await post(app,'',{provider:'dots',key,text:'旧页面发送'})).status).toBe(409);
    for(let i=0;i<2;i++)await post(app,'',{provider:'dots',key,connection,text:'新消息'});
    const [delegate,track]=bridgeTools(root,'scope','turn');
    const job=await required(delegate).execute('a',task);
    expect(job.details).toMatchObject({state:'dispatching'});
    const draft=(await required(delegate).execute('b',{...task,provider:'dots'})).details as {message_id:string;state:string};
    expect(draft.state).toBe('draft');
    await run();
    await run();
    expect(sent).toHaveLength(4);
    expect(JSON.stringify(notification(required(live)))).not.toContain('新任务');
    expect(packet(required(live))).toMatchObject({criteria:task.criteria,text:task.text});
    expect(JSON.stringify(packet(required(live)))).not.toContain(task.reason);
    expect(db.bind('muse').list({channel:'default'}).messages).toHaveLength(1);
    const chat=required(q.inbox()[0]);
    expect(chat.text).toBe('新消息');
    expect(q.finish('dots',chat.message_id,'回信')).toBe(true);
    expect(q.finish('dots',chat.message_id,'重复')).toBe(false);
    reply='外部结论';
    await run();
    await reviewNext(root,async()=>JSON.stringify({verdict:'accepted',summary:'验收通过'}));
    expect((await required(track).execute('t',{})).details).toMatchObject([{summary:'验收通过'}, {state:'draft'}]);
    expect((await post(app,'/decision',{id:draft.message_id,approve:true,connection})).status).toBe(200);
    await run();
    expect(q.inbox()[0]).toMatchObject({kind:'task',criteria:task.criteria});
    await post(app,'/pair',{action:'disconnect',provider:'dots'});
    expect(q.inbox()).toEqual([]);
  }finally{db.close();}
});

test('小 d 真实 stdio 只暴露当前投递，发信结果未知不重复外发',async()=>{
  const root=dir();
  const path=bridgePath(root);
  const store=openMailbox(path);
  const client=new Client({name:'bridge-test',version:'1'});
  let calls=0;
  const io:Transport={...quiet,send:async()=>{calls++;throw Error('timeout');},relay:async()=>({})};
  try{
    store.delivery.start(dots);
    await dispatchMail(root,io);await dispatchMail(root,io);
    expect(calls).toBe(1);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../scripts/dots-mail.ts',import.meta.url)),path]}));
    const result=await client.callTool({name:'read_inbox',arguments:{}});
    const [item]=JSON.parse(required((result.content as {text:string}[])[0]).text);
    expect(item.kind).toBe('probe');
    const r=await client.callTool({name:'reply_message',arguments:{message_id:item.message_id,text:item.text}});
    expect(r.isError).not.toBe(true);
    expect(store.contact('dots').state).toBe('verified');
  }finally{await client.close();store.close();}
});

test('过期或错误验证码不能激活',()=>{
  let time=100;
  const store=openMailbox(':memory:',()=>time);
  const q=store.delivery;
  try{
    q.start(muse);
    const item=required(q.active('muse'));
    q.phase(item.message_id,'queued','sent');
    expect(q.finish('muse',item.token,'wrong')).toBe(false);
    expect(store.contact('muse').state).toBe('failed');
    q.start(muse);
    time+=600001;q.expire();
    expect(store.contact('muse').state).toBe('failed');
    expect(q.active('muse')).toBeUndefined();
  }finally{store.close();}
});

test('已发布的 Muse 消息断开后撤销，不向新绑定重放',async()=>{
  const root=dir();
  const store=openMailbox(bridgePath(root));
  const ops:string[]=[];
  const io:Transport={...quiet,send:async()=>{ops.push('send');},relay:async op=>{ops.push(op);return {};}};
  try{
    const q=store.delivery;
    q.start(muse);
    await dispatchMail(root,io);
    const old=required(q.active('muse'));
    q.disconnect('muse');
    expect(q.finish('muse',old.token,old.text)).toBe(false);
    await dispatchMail(root,io);
    await dispatchMail(root,io);
    expect(ops).toEqual(['publish','send','revoke']);
  }finally{store.close();}
});

test('重启后只恢复发信之前的准备工作，已开始发送的消息不重发',async()=>{
  const root=dir();
  const store=openMailbox(bridgePath(root));
  const sent:string[]=[];
  const io:Transport={...quiet,send:async m=>{sent.push(m.provider);},relay:async()=>({})};
  try{
    const q=store.delivery;
    q.start(dots);q.start(muse);
    q.phase(required(q.active('dots')).message_id,'queued','sending');
    q.phase(required(q.active('muse')).message_id,'queued','preparing');
    await dispatchMail(root,io,true);
    expect(sent).toEqual(['muse']);
    expect(q.active('dots')?.phase).toBe('unknown');
  }finally{store.close();}
});

test.each(['muse','dots'] as const)('%s 邮件明确没发出去：看板显示排队中，Gmail 就绪后用同一编号再发',async provider=>{
  const r=mailRig(provider);
  try{
    r.unsent();
    await dispatchMail(r.root,r.io);await dispatchMail(r.root,r.io);
    expect(r.tokens).toHaveLength(1);
    expect(r.phase()).toBe('queued');
    r.recovered();
    await dispatchMail(r.root,r.io);
    expect(r.tokens).toHaveLength(2);
    expect(r.tokens[1]).toBe(r.tokens[0]);
    expect(r.phase()).toBe('sent');
  }finally{r.store.close();}
});

test.each([
  ['连接器报错但没说没发出去',async()=>({text:'上游 500',isError:true})],
  ['调用直接抛错',async()=>{throw Error('上游 500');}],
])('%s：记为结果不明，只发一次，原始报错进日志',async(_,answer)=>{
  const r=mailRig('dots');
  try{
    r.gmail.answer=answer;
    await dispatchMail(r.root,r.io);await dispatchMail(r.root,r.io);
    expect(r.tokens).toHaveLength(1);
    expect(r.phase()).toBe('unknown');
    expect(r.warns.join()).toContain('上游 500');
  }finally{r.store.close();}
});

test('邮件没发出去时断开 Muse：中继上的任务撤掉，不再发信',async()=>{
  const r=mailRig('muse');
  try{
    r.unsent();
    await dispatchMail(r.root,r.io);
    expect(r.phase()).toBe('queued');
    r.q.disconnect('muse');
    r.recovered();
    await dispatchMail(r.root,r.io);await dispatchMail(r.root,r.io);
    expect(r.ops).toEqual(['publish','revoke']);
    expect(r.tokens).toHaveLength(1);
  }finally{r.store.close();}
});

test.each(['muse','dots'] as const)('%s 邮件没发出去后重启：仍用同一编号续投',async provider=>{
  const r=mailRig(provider);
  try{
    r.unsent();
    await dispatchMail(r.root,r.io);
    r.recovered();
    await dispatchMail(r.root,r.io,true);
    expect(r.tokens).toHaveLength(2);
    expect(r.tokens[1]).toBe(r.tokens[0]);
    expect(r.phase()).toBe('sent');
  }finally{r.store.close();}
});

test('排在后面的不算时间：前一条到期让位后，它还有完整的一小时',()=>{
  let time=1000;
  const store=openMailbox(':memory:',()=>time);
  const q=store.delivery;
  try{
    q.start(muse);
    const probe=required(q.active('muse'));
    q.phase(probe.message_id,'queued','sent');
    q.finish('muse',probe.token,probe.text);
    say({store},'前一条');
    const head=required(q.active('muse'));
    q.phase(head.message_id,'queued','sent');
    time+=60_000;
    const next=say({store},'后一条');
    time=head.expires;
    q.expire();
    expect(state({store},head.message_id)).toBe('failed');
    expect(q.active('muse')).toMatchObject({message_id:next,expires:time+3600_000});
    // 轮到它以后照常计时。
    time+=3600_000;
    q.expire();
    expect(state({store},next)).toBe('failed');
  }finally{store.close();}
});

test('Muse 这一拍没走完：原因进日志，一样的只记一次，好了再坏重新记',async()=>{
  const r=mailRig('muse');
  let broken=true;
  const run=()=>dispatchMail(r.root,{...r.io,relay:async()=>{
    if(broken)throw Error('relay_unavailable',{cause:Error('ssh: timeout')});
    return {};
  }});
  try{
    await run();await run();
    expect(r.phase()).toBe('queued');
    expect(r.warns).toEqual(['Muse 收发卡住，稍后再试：relay_unavailable：ssh: timeout']);
    broken=false;await run();
    broken=true;await run();
    expect(r.warns).toHaveLength(2);
  }finally{r.store.close();}
});

test('中继的回话：只有 poll 说没有这条才算丢了，别的拒绝和看不懂的都带原话报错',()=>{
  const gone='{"error":"unavailable"}';
  expect(relayAnswer('poll','{"ok":true,"reply":null}')).toMatchObject({reply:null});
  expect(relayAnswer('poll',gone)).toEqual({lost:true});
  expect(()=>relayAnswer('publish',gone)).toThrow('relay_refused');
  expect(()=>relayAnswer('poll','')).toThrow('relay_invalid');
});
