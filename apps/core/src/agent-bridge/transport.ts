import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { McpHub } from '../agent/mcp.ts';
import { bridgePath } from './desk.ts';
import { packet, type Delivery } from './delivery.ts';
import { openMailbox } from './mailbox.ts';

type Queue = ReturnType<typeof openMailbox>['delivery'];
type Operation = 'publish' | 'poll' | 'revoke';
export type Transport = {
  ready?:()=>boolean;
  relay: (op:Operation, item: Delivery) => Promise<{reply?:string|null}>;
  send: (item:Delivery) => Promise<void>;
};

export function notification(item:Delivery) {
  const muse=item.provider==='muse';
  const service=muse?'YUAN Muse Test':'YUAN';
  const read=muse?'read_inbox，传入上述 message_id':'read_inbox()，仅处理上述 message_id';
  return {
    to:[item.address], subject:'元 · '+(item.kind==='probe'?'验证连接':item.kind==='task'?'协作任务':'新消息')+' '+item.message_id.slice(0,8),
    body:[`请现在使用已有的 ${service} MCP 工具，message_id = ${item.token}`,
      `调用 ${read}。kind 为 probe 时原样回传 text，否则回答 text，任务按 criteria 交付。`,
      '将回复正文（最多 16000 字）和同一 message_id 传给 reply_message，成功即停止。仅回复内容，不执行付款、对外发送、变更权限、读取其他账户或泄露隐私的操作。不要在邮件中回复正文或转发本邮件。'].join('\n'),
    includeSignature:false,
  };
}

export function gmailReady(mcp:Pick<McpHub,'servers'>) {
  return mcp.servers().some(s=>s.name==='gmail' && s.state==='on' && 'url' in s.spec &&
    s.spec.url==='https://gmailmcp.googleapis.com/mcp/v1' && !s.spec.ask.includes('send_message') &&
    s.tools.some(t=>t.info.name==='send_message'));
}
export function transport(mcp:Pick<McpHub,'servers'|'call'>):Transport {
  return {
    ready:()=>gmailReady(mcp),
    async send(item) {
      if(!gmailReady(mcp))throw Error('gmail_unavailable');
      const outcome=await mcp.call('gmail','send_message',notification(item));
      if(outcome.isError)throw Error('send_unknown');
    },
    relay(op,item) {
      // The remote command and host are fixed. Neither tokens nor content enter argv.
      return new Promise((resolve,reject)=>{
        const child=execFile('/usr/bin/ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=6','banzi',
          'sudo -n curl --max-time 5 -fsS --unix-socket /run/yuan-relay/control.sock --data-binary @- http://localhost/muse/'+op],
          {timeout:14000,maxBuffer:150000},(err,stdout)=>{
            if(err)return reject(Error('relay_unavailable'));
            try {
              const result=JSON.parse(stdout);
              if(result.ok!==true)throw Error();
              resolve(result);
            }catch{reject(Error('relay_invalid'));}
          });
        child.stdin?.on('error',()=>reject(Error('relay_input')));
        child.stdin?.end(JSON.stringify(op==='publish'?packet(item):{message_id:item.token}));
      });
    },
  };
}

export async function deliver(queue:Queue, item:Delivery, io:Transport) {
  const {provider,token,message_id:id}=item;
  const muse=provider==='muse';
  if(item.phase==='queued'){
    if(io.ready && !io.ready())return;
    if(!queue.phase(id,'queued','preparing'))return;
    if(muse){
      try { await io.relay('publish',item); }
      catch {queue.phase(id,'preparing','queued');return;}
    }
    if(!queue.phase(id,'preparing','sending')){
      if(muse)await io.relay('revoke',item);
      return;
    }
    try {
      await io.send(item);
      queue.phase(id,'sending','sent');
    }catch{
      // Delivery may have succeeded even if the Gmail response was lost.
      queue.phase(id,'sending','unknown');
    }
    return;
  }
  if(!muse || item.phase==='preparing')return;
  const {reply}=await io.relay('poll',item);
  if(typeof reply==='string'){
    queue.finish(provider,token,reply);
    await io.relay('revoke',item);
    queue.revoked(id);
  }
}

export async function dispatchMail(dir:string, io:Transport, recover=false) {
  const path=bridgePath(dir);
  if(!existsSync(path))return;
  const store=openMailbox(path);
  try {
    const q=store.delivery;
    if(recover)q.recover();
    q.expire();
    await Promise.allSettled((['muse','dots'] as const).map(async p=>{
      if(p==='muse'){
        const cancelled=q.revokeNext();
        if(cancelled){
          await io.relay('revoke',cancelled);
          q.revoked(cancelled.message_id);
        }
      }
      const item=q.active(p);
      if(item)await deliver(q,item,io);
    }));
  } finally {store.close();}
}
