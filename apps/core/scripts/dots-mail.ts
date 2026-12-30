// Dedicated stdio endpoint for the owner's OpenAI tunnel. Never expose this
// transport over an unauthenticated HTTP listener.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import { collectFiles, relayFiles } from '../src/agent-bridge/files.ts';
import { RELAY, uploadGuide } from '../src/agent-bridge/upload.ts';
import { serveEvents } from '../src/agent-bridge/event-server.ts';
import { postCallback } from '../src/agent-bridge/wake.ts';

const [path,relay=RELAY]=process.argv.slice(2);
if(!path || resolve(path)!==path || !existsSync(path))throw Error('Expected absolute mailbox path');
process.umask(0o077);
const store=openMailbox(path);
// SDK 的能力类型里还没有 events，先放进变量再传。
const capabilities={tools:{},events:{}};
const server=new McpServer({name:'yuan-dots',version:'1.0.0'},{capabilities});
const result=(data:unknown,isError=false)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],isError});
const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
server.registerTool('get_bridge_status',{description:'Check the dots mailbox.',inputSchema:{},annotations},
  ()=>result({provider:'dots',mode:store.delivery.subscription()?'event':'mail'}));
server.registerTool('read_inbox',{description:'Read the current YUAN request.',inputSchema:{},annotations},
  async()=>result(await Promise.all(store.delivery.collect().map(async item=>{
    if(item.kind==='probe')return item;
    // 中继没开口子就不给上传说明，免得它白传。
    const open=await relayFiles('dots',item.message_id,AbortSignal.timeout(8000),relay).catch((e:unknown)=>{console.error('relay_files',e);});
    return open?{...item,upload:uploadGuide('dots',item.message_id,relay)}:item;
  }))));
server.registerTool('reply_message',{description:'Answer the current request once. Echo the exact code for probes.',
  inputSchema:{message_id:z.string().regex(/^[a-f0-9]{64}$/),text:z.string().trim().min(1).max(16000)},
  annotations:{...annotations,readOnlyHint:false}},async({message_id,text})=>{
    const item=store.delivery.inbox().find(m=>m.message_id===message_id);
    if(!item)return result({error:'unavailable'},true);
    const files=item.kind==='probe'?[]:await collectFiles(dirname(path),'dots',message_id,relay);
    const ok=store.delivery.finish('dots',message_id,text,false,files);
    // 只报文件名和没取到的原因，不把本机路径给对方。
    return ok?result({status:'done',files:files.map(f=>f.startsWith('[附件没取到]')?f:basename(f))}):result({error:'unavailable'},true);
  });
serveEvents(server.server,store.delivery,postCallback);
server.server.onclose=store.close;
await server.connect(new StdioServerTransport());
