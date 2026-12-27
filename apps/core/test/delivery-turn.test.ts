import {expect,it} from 'vitest';
import {boot,route,call,replied,assign,job,make,botReqs,text,toolsOf,until} from './bots-assign-rig.ts';
import {estimateTokens} from '../src/memory/inject.ts';
import {git} from '../src/workers/worktree.ts';
import {waitFor} from './helpers.ts';

it('创建和指挥走真实工具，产品岗只收到当前需求，重复建岗不多出对话',async()=>{
  const r=await boot({workers:true,scene:'silent'});
  git(r.work,['init','-q','-b','main']);
  git(r.work,['-c','user.name=Test','-c','user.email=test@localhost','commit','-q','--allow-empty','-m','base']);
  const R=route(r);
  const team={product_bot:'产品',review_bot:'验收'};
  for(const word of ['建立','再建']){
    R.main.push(call('setup_delivery_team',team),{text:word+'结果'});
    await r.say(word+'产品和验收岗');
    await replied(r,word+'结果');
    expect(r.sql('SELECT name FROM bots')).toHaveLength(2);
  }
  expect(r.fake.requests).toHaveLength(4);
  R.main.push(call('plan',{title:'搜索',steps:[{...team,repo:r.work,worker:'claude-code',key:'dev',title:'搜索',expect:'标题搜索'}]}),{text:'已安排'});
  R.bot('产品').push({text:JSON.stringify({criteria:[{expected:'匹配标题',example:'备注不计'}]})});
  await r.say('按标题搜索。不要发布。');
  await replied(r,'已安排');
  await waitFor(()=>r.sql('SELECT id FROM assignments').length===1,5000);
  const req=botReqs(r,'产品')[0]?.body??'';
  expect(text(req)).toContain('不要发布');
  expect(toolsOf(req)).toEqual(['ask_yuan']);
  expect(r.sql('SELECT id FROM tickets WHERE bot_id IS NOT NULL')).toHaveLength(1);
});

it('同岗无关长历史不会进入新票，保留验法和原话',async()=>{
  const r=await boot();const R=route(r);const b=await make(r);
  await r.json('/api/bots/'+b.id,'PATCH',{notes:'按入账日',checks:'检查重复流水'});
  R.bot('记账').push({text:'收到'});
  await r.say('隔离标记'+'旧材料'.repeat(2000),b.conv);await replied(r,'收到',b.conv);
  R.main.push(assign(job),{text:'交了'},{text:'交回'});
  R.bot('记账').push({text:'完成'});
  await r.say('只核对今天的流水');
  await until(r,t=>t.status==='completed');
  const req=botReqs(r).at(-1)?.body??'';
  console.info('受托请求消息估算',estimateTokens(text(req)));
  expect(text(req)).not.toContain('隔离标记');
  expect(text(req)).toContain('只核对今天的流水');
  expect(text(req)).toContain('检查重复流水');
  expect(toolsOf(req)).not.toContain('recall');
});
