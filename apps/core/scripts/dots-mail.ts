// Dedicated stdio endpoint for the owner's OpenAI tunnel. Never expose this
// transport over an unauthenticated HTTP listener.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';

const path=process.argv[2];
if(!path || resolve(path)!==path || !existsSync(path))throw Error('Expected absolute mailbox path');
process.umask(0o077);
const store=openMailbox(path);
const server=new McpServer({name:'yuan-dots',version:'1.0.0'});
const result=(data:unknown,isError=false)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],isError});
const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
server.registerTool('get_bridge_status',{description:'Check the dots mailbox.',inputSchema:{},annotations},
  ()=>result({provider:'dots',mode:'mail'}));
server.registerTool('read_inbox',{description:'Read only the current email-triggered request.',inputSchema:{},annotations},
  ()=>result(store.delivery.inbox()));
server.registerTool('reply_message',{description:'Answer the current request once. Echo the exact code for probes.',
  inputSchema:{message_id:z.string().regex(/^[a-f0-9]{64}$/),text:z.string().trim().min(1).max(16000)},
  annotations:{...annotations,readOnlyHint:false}},({message_id,text})=>{
    const ok=store.delivery.finish('dots',message_id,text);
    return ok?result({status:'done'}):result({error:'unavailable'},true);
  });
server.server.onclose=store.close;
await server.connect(new StdioServerTransport());
