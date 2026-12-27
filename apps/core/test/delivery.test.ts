import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { git } from '../src/workers/worktree.ts';
import { insertBot } from '../src/bots/store.ts';
import { settleTicket } from '../src/bots/assign.ts';
import { stagePlans,writePlan,judgeStep,planView,type PlanDeps } from '../src/agent/plans.ts';
import { awaitingTickets } from '../src/ledger/accept.ts';

for(const scenario of ['empty','pass','stale','missing','revise']) it('专岗协作 '+scenario,()=>{
  const repo=mkdtempSync(join(tmpdir(),'delivery-'));
  git(repo,['init','-q','-b','candidate']);
  const commit=()=>git(repo,['-c','user.name=Test','-c','user.email=test@localhost','commit','-q','--allow-empty','-m','test']);
  commit();
  const l=new Ledger(repo);
  try {
    const db=l.db;
    for(const name of ['产品','验收']) insertBot(db,{name,role:name,skills:[],at:new Date().toISOString()});
    const tickets=new Tickets(l);
    const deps:PlanDeps={tickets,prepare:(s,e)=>({ok:true,input:{repo,title:s.title,goal:s.expect,worker:'claude-code',nodeId:'mac',threadId:e.threadId}})};
    const turn={id:'turn-1',threadId:'thr-main',srcEventIds:['u1'],episodeId:null,source:'chat' as const};
    const step={key:'dev',repo,product_bot:'产品',review_bot:'验收',expect:'按标题搜',title:'搜索'};
    const r=writePlan(l,'op',turn,{title:'搜索',steps:[step]},deps);
    if(!r.ok) throw Error(r.text);
    const id=r.plan.id;
    const bot=()=> (db.prepare('SELECT id FROM tickets WHERE bot_id IS NOT NULL ORDER BY rowid DESC LIMIT 1').get() as {id:string}).id;
    const finish=(data:unknown)=>settleTicket(l,bot(),{kind:'result',text:JSON.stringify(data),files:[]});
    const old=bot();
    if(scenario==='revise'){
      expect(writePlan(l,'op2',{...turn,id:'turn-2',srcEventIds:['u2']},{planId:id,title:'搜索',reason:'改范围',steps:[{...step,expect:'含已完成'}]},deps).ok).toBe(true);
      expect(bot()).not.toBe(old);
      expect(settleTicket(l,old,{kind:'result',text:'旧报告',files:[]})).toBe(false);
    }
    finish({criteria:[{expected:'仅标题',example:'备注命中不显示'}]});
    stagePlans(l,deps);stagePlans(l,deps);
    const ticket=planView(l,id).steps[0]?.ticket_id;
    if(!ticket) throw Error('未启动');
    const a=tickets.latest(ticket);
    if(!a) throw Error('无工人');
    db.prepare("UPDATE sessions SET branch='candidate' WHERE id=?").run(a.session_id);
    const payload={head:git(repo,['rev-parse','HEAD']),verdict:'pass',checks:[{status:'pass',check:{kind:'command',cmd:'test'},reason:'退出码 0',tail:scenario==='empty'?'':'标题命中，备注不命中'}]};
    const event=db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES (?,'verify',?,?)").run(a.id,JSON.stringify(payload),new Date().toISOString());
    db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
    tickets.setState(ticket,'ended','done');
    stagePlans(l,deps);
    if(scenario==='empty'){ expect(planView(l,id).status).toBe('stopped');return; }
    expect(bot()).not.toBe(old);
    expect(awaitingTickets(l)).toHaveLength(0);
    if(scenario==='stale') commit();
    finish({checks:[{id:'A1',status:'pass',actual:'命中',evidence:scenario==='missing'?'fake':'V'+event.lastInsertRowid+'.1'}]});
    stagePlans(l,deps);
    if(scenario==='stale'||scenario==='missing'){
      expect(planView(l,id).status).toBe('stopped');return;
    }
    expect(judgeStep(l,'judge',{planId:id,key:'dev',verdict:'pass'},deps).ok).toBe(true);
    expect(awaitingTickets(l).map(t=>t.id)).toEqual([ticket]);
  } finally {l.close();}
});
