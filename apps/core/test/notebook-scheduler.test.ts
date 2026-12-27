import { acceptInput } from '../src/agent/input.ts';
import { expect, it } from 'vitest';
import { yuanFixture } from './agent-helpers.ts';
import { schedFixture } from './scheduler-helpers.ts';
import { applyJot } from '../src/recents/jot.ts';
import { liveRecents } from '../src/recents/store.ts';
import { notifications } from '../src/recents/notifications.ts';
import { seedFactory } from '../src/scheduler/store.ts';
import { startScheduler } from '../src/scheduler/scheduler.ts';

const timezone = 'Asia/Shanghai';
const now = new Date('2026-12-02T00:00Z');
const origin = {srcEventIds:['in-1'],timezone,now};

it.each(['silent','replied','failed'] as const)('同源重试只响一次，不勾完，保留 %s 通知历史', outcome=>{
  const f=schedFixture(now.toISOString());
  const args = {op:'add',kind:'todo',text:'准备展签',notify_at:new Date(+now+60000)} as const;
  const result=applyJot(f.ledger,args,origin);
  if(typeof result==='string') throw Error(result);
  applyJot(f.ledger,args,origin);
  f.clock.ms+=60000;
  f.tick();f.tick();
  expect(f.accepted).toHaveLength(1);
  expect(f.accepted[0]?.text).toContain('<yuan_data kind="notification">');
  const event=f.accepted[0]?.id as string;
  const turn=f.startTurn(event);
  f.endTurn(event,outcome,turn);
  expect(liveRecents(f.ledger)).toHaveLength(1);
  applyJot(f.ledger,{op:'close',id:result.id,how:'done'},{...origin,now:args.notify_at});
  expect(notifications(f.ledger)).toMatchObject([{state:({silent:'静默',replied:'已回复',failed:'失败'})[outcome]}]);
});

it('晨报真实调度只带到期项，已发布的目标计一次，随记和暂停项不主动问',async()=>{
  const t=new Date(+now+6*60000);
  const f=yuanFixture({now:()=>t});
  seedFactory(f.ledger,timezone,now);
  const add=(text:string)=>applyJot(f.ledger,{op:'add',kind:'todo',text,due_on:'2026-12-02'},origin);
  add('交设计稿');
  const paused=add('整理旧外壳');
  if(typeof paused==='string') throw Error(paused);
  applyJot(f.ledger,{op:'update',id:paused.id,paused:true},origin);
  applyJot(f.ledger,{op:'add',kind:'idea',text:'防水按键灵感'},origin);
  applyJot(f.ledger,{op:'add',kind:'context',text:'看牙',date:'2026-12-02',time:'15:00'},origin);
  // 换个说法也要计上，不然早晚会各问一遍。
  f.fake.plan.push({text:'设计的稿子今天要交，写得怎么样了？'});
  const scheduler=startScheduler({ledger:f.ledger,config:f.config,hub:{publish:()=>{}},now:()=>+t,yuan:f.yuan,
    accept: input=>acceptInput(f,input)});
  try {
    await f.yuan.settled();
    const prompt=f.fake.requests[0]?.body;
    expect(prompt).toContain('交设计稿');
    expect(prompt).toContain('看牙');
    expect(prompt).not.toContain('整理旧外壳');
    expect(prompt).not.toContain('防水按键灵感');
    expect(liveRecents(f.ledger).filter(r=>r.mentions>0)).toMatchObject([{text:'交设计稿',mentions:1}]);
  } finally {scheduler.stop();}
});
