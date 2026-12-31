import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { bridgePath } from '../src/agent-bridge/desk.ts';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import { transport, type Transport } from '../src/agent-bridge/transport.ts';

export function required<T>(value:T|undefined):T {
  if(value===undefined)throw Error('missing test fixture');
  return value;
}
export const quiet={files:async()=>[],warn:()=>undefined};
export const dir=()=>mkdtempSync(join(tmpdir(),'yuan-mail-'));
export const post=(app:Hono,suffix:string,data:unknown)=>app.request('/api/bridge'+suffix,{method:'POST',body:JSON.stringify(data)});
export const task={text:'新任务',criteria:'只输出结论',reason:'只在本地保留',provider:'muse'};
export const dots={provider:'dots',address:'bot@dotmail.com'} as const;
export const muse={provider:'muse',address:'bot@muse.ai',automatic:true} as const;

// 真的发信通道接假连接器；中继不走 ssh。
export function mailRig(provider:'muse'|'dots'){
  const root=dir();
  const store=openMailbox(bridgePath(root));
  const q=store.delivery;
  q.start(provider==='muse'?muse:dots);
  const probe=required(q.active(provider));
  q.phase(probe.message_id,'queued','sent');
  q.finish(provider,probe.token,probe.text);
  // 配对那封不参与下面的中继记录。
  q.revoked(probe.message_id);
  store.bind(provider).send({kind:'message',channel:'default',text:'带个话',idempotency_key:'k'});
  const ops:string[]=[],warns:string[]=[],tokens:string[]=[];
  const gmail={on:true,answer:async():Promise<{text:string;isError:boolean;unsent?:true}>=>({text:'ok',isError:false})};
  const mcp={
    servers:()=>[{name:'gmail',state:gmail.on?'on':'auth',spec:{url:'https://gmailmcp.googleapis.com/mcp/v1',ask:[]},tools:[{info:{name:'send_message'}}]}],
    call:async(_server:string,_tool:string,args:{body:string})=>{
      tokens.push(required(/message_id = (\w+)/.exec(args.body)?.[1]));
      return gmail.answer();
    },
  };
  const io:Transport={...transport(mcp as unknown as Parameters<typeof transport>[0],root,text=>{warns.push(text);}),
    relay:async op=>{ops.push(op);return {};},files:async()=>[]};
  const unsent=()=>{
    gmail.answer=async()=>{gmail.on=false;return {text:'这台连接器要重新连接',isError:true,unsent:true};};
  };
  const recovered=()=>{gmail.on=true;gmail.answer=async()=>({text:'ok',isError:false});};
  const phase=()=>(required(store.history(provider)[0]) as {phase?:string}).phase;
  return {root,store,q,gmail,io,ops,warns,tokens,unsent,recovered,phase};
}

export const say=(r:{store:ReturnType<typeof openMailbox>},text:string)=>
  r.store.bind('muse').send({kind:'message',channel:'default',text,idempotency_key:text}).message_id;
export const state=(r:{store:ReturnType<typeof openMailbox>},id:string)=>r.store.history('muse').find(m=>m.message_id===id)?.state;
