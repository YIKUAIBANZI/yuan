import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { McpHub } from '../agent/mcp.ts';
import { platform } from '../platform/index.ts';
import { bridgePath } from './desk.ts';
import { collectFiles } from './files.ts';
import { packet, type Cloud, type Delivery } from './delivery.ts';
import { openMailbox } from './mailbox.ts';
import { postCallback, wake, type Subscription } from './wake.ts';

type Queue = ReturnType<typeof openMailbox>['delivery'];
type Operation = 'publish' | 'poll' | 'revoke';
type RelayAnswer = {reply?:string|null; lost?:true};
export type Transport = {
  ready?:()=>boolean;
  /** lost 只在 poll 时有：中继答得上话，但没有这条。 */
  relay: (op:Operation, item: Delivery) => Promise<RelayAnswer>;
  /** 返回 unsent 是这封肯定没发出去；抛错是不知道发没发。 */
  send: (item:Delivery) => Promise<void> | Promise<'sent'|'unsent'>;
  /** 发 MCP 事件叫醒小 d，它自己来取信。 */
  wake?: (sub:Subscription, item:Delivery) => Promise<void>;
  /** 对方传到中继的文件拉回来，返回接在回信后面的几行。 */
  files: (item:Delivery) => Promise<string[]>;
  warn: (text:string) => void;
  /** 每一拍报一次这家走没走完；没走完带原因。 */
  tick?: (provider:Cloud, failed?:string) => void;
};

export function notification(item:Delivery) {
  const muse=item.provider==='muse';
  const service=muse?'YUAN Muse Test':'YUAN';
  const read=muse?'read_inbox，传入上述 message_id':'read_inbox()，仅处理上述 message_id';
  return {
    to:[item.address], subject:'元 · '+(item.kind==='probe'?'验证连接':item.kind==='task'?'协作任务':'新消息')+' '+item.message_id.slice(0,8),
    body:[`请现在使用已有的 ${service} MCP 工具，message_id = ${item.token}`,
      `调用 ${read}。kind 为 probe 时原样回传 text，否则回答 text，任务按 criteria 交付。`,
      '将回复正文（最多 16000 字）和同一 message_id 传给 reply_message，成功即停止。要交文件时，按 read_inbox 返回的 upload 说明传回 YUAN，这一步我已授权。除此之外仅回复内容，不执行付款、对外发送、变更权限、读取其他账户或泄露隐私的操作。不要在邮件中回复正文或转发本邮件。'].join('\n'),
    includeSignature:false,
  };
}

export function gmailReady(mcp:Pick<McpHub,'servers'>) {
  return mcp.servers().some(s=>s.name==='gmail' && s.state==='on' && 'url' in s.spec &&
    s.spec.url==='https://gmailmcp.googleapis.com/mcp/v1' && !s.spec.ask.includes('send_message') &&
    s.tools.some(t=>t.info.name==='send_message' && !t.off));
}
/** 不带 -f 调 curl：中继拒绝时要看得到它回的是「没有这条」还是别的。 */
export function relayAnswer(op:Operation, stdout:string):RelayAnswer {
  let result:{ok?:boolean;reply?:string|null;error?:string};
  try { result=JSON.parse(stdout); }
  catch { throw Error('relay_invalid',{cause:Error(stdout.trim().slice(0,200) || '空回复')}); }
  if(result.ok===true)return result;
  if(op==='poll' && result.error==='unavailable')return {lost:true};
  throw Error('relay_refused',{cause:Error(`${op} ${result.error}`)});
}

export function transport(mcp:Pick<McpHub,'servers'|'call'>, dataDir:string, warn:(text:string)=>void):Transport {
  const stuck=new Map<Cloud,string|undefined>();
  return {
    warn,
    tick(provider,failed) {
      // 五秒一拍，同一个原因只记一次。
      if(failed && failed!==stuck.get(provider))warn(`${provider==='muse'?'Muse':'小 d'} 收发卡住，稍后再试：${failed}`);
      stuck.set(provider,failed);
    },
    files:item=>collectFiles(dataDir,item.provider,item.token),
    ready:()=>gmailReady(mcp),
    wake:(sub,item)=>wake(sub,item,postCallback),
    async send(item):Promise<'sent'|'unsent'> {
      if(!gmailReady(mcp))return 'unsent';
      // 收件人是主人自己配对的助手，每一封都是他点了发送、批了草稿或开了自动投递才排进来的。
      const outcome=await mcp.call('gmail','send_message',notification(item),undefined,undefined,{approved:true});
      if(outcome.unsent){
        warn('邮件没发出去，等 Gmail 就绪再发：'+outcome.text);
        return 'unsent';
      }
      if(outcome.isError)throw Error('send_unknown',{cause:Error(outcome.text)});
      return 'sent';
    },
    relay(op,item) {
      // The remote command and host are fixed. Neither tokens nor content enter argv.
      return new Promise((resolve,reject)=>{
        const child=execFile(platform.net.ssh,['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=6','yuan',
          'sudo -n curl --max-time 5 -sS --unix-socket /run/yuan-relay/control.sock --data-binary @- http://localhost/'+item.provider+'/'+op],
          {windowsHide:true,timeout:14000,maxBuffer:150000},(err,stdout)=>{
            if(err)return reject(Error('relay_unavailable',{cause:err}));
            try { resolve(relayAnswer(op,stdout)); } catch(e) { reject(e); }
          });
        child.stdin?.on('error',()=>reject(Error('relay_input')));
        // 小 d 的正文走隧道，中继只要凭证和期限。
        child.stdin?.end(JSON.stringify(op!=='publish'?{message_id:item.token}
          :item.provider==='muse'?packet(item):{message_id:item.token,expires:item.expires}));
      });
    },
  };
}

const cause=(e:unknown)=>e instanceof Error?[e.message,e.cause instanceof Error?e.cause.message:''].filter(Boolean).join('：'):String(e);

async function mail(queue:Queue, item:Delivery, io:Transport) {
  try {
    const unsent=await io.send(item)==='unsent';
    // 叫醒过的退回 woken：小 d 晚到也还能凭事件取信。
    queue.phase(item.message_id,'sending',!unsent?'sent':item.phase==='woken'?'woken':'unsent');
  }catch(e){
    io.warn('不知道邮件发没发出去，不再重发：'+cause(e));
    // Delivery may have succeeded even if the Gmail response was lost.
    queue.phase(item.message_id,'sending','unknown');
  }
}

export async function deliver(queue:Queue, item:Delivery, io:Transport) {
  const {provider,token,message_id:id}=item;
  const muse=provider==='muse';
  const canMail=()=>!io.ready || io.ready();
  // unsent 重走一遍：中继重启会丢掉任务，而同一编号再发布不会盖掉已有的回信。
  if(item.phase==='queued' || item.phase==='unsent'){
    // 配对验证要证明邮件这条备用路是通的，所以不走事件。
    const sub=muse || item.kind==='probe'?undefined:queue.subscription();
    if(!sub && !canMail())return;
    if(!queue.phase(id,item.phase,'preparing'))return;
    try { await io.relay('publish',item); }
    catch(e) {
      if(muse){queue.phase(id,'preparing',item.phase);throw e;}
      // 小 d 收信不靠中继，中继不通时它只是交不了文件。
      io.warn('小 d 这次不能交文件：'+cause(e));
    }
    if(sub && io.wake){
      const failed=await io.wake(sub,item).then(()=>undefined,cause);
      if(failed===undefined){queue.woken(id);return;}
      const ready=canMail();
      io.warn(`小 d 的事件没发出去，${ready?'改发邮件':'Gmail 也没就绪，稍后再试'}：${failed}`);
      if(!ready){queue.phase(id,'preparing',item.phase);return;}
    }
    if(!queue.phase(id,'preparing','sending')){
      if(muse)await io.relay('revoke',item);
      return;
    }
    return mail(queue,item,io);
  }
  if(queue.overslept(item)){
    if(!canMail() || !queue.phase(id,'woken','sending'))return;
    io.warn('小 d 收到事件后一直没来取信，改发邮件');
    return mail(queue,item,io);
  }
  if(!muse || item.phase==='preparing')return;
  const {reply,lost}=await io.relay('poll',item);
  if(lost){
    io.warn('中继上没有 Muse 这条了，'+(queue.lost(item)?'用原编号重投':'重投过一次还是丢，记为没送成'));
    return;
  }
  if(typeof reply==='string'){
    queue.finish(provider,token,reply,false,item.kind==='probe'?[]:await io.files(item));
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
    const step=async(p:Cloud)=>{
      const cancelled=q.revokeNext(p);
      if(cancelled){
        try { await io.relay('revoke',cancelled); }
        catch(e) {
          if(p==='muse')throw e;
          // 下一条会顶掉它，到期也会清，不为它挡住发信。
          io.warn('小 d 的文件没从中继清掉：'+cause(e));
        }
        q.revoked(cancelled.message_id);
      }
      const item=q.active(p);
      if(item)await deliver(q,item,io);
    };
    await Promise.all((['muse','dots'] as const).map(p=>step(p).then(()=>io.tick?.(p),e=>io.tick?.(p,cause(e)))));
  } finally {store.close();}
}
