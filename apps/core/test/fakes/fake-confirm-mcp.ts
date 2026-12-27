// 假 MCP 服务（stdio）：照 Gmail 的样子，动手前在工具调用当中发 form elicitation 要主人确认；客户端不支持就回 -32021 那句。
// trash_thread：空表，纯确认。create_filter：一个必填勾选框、一个带默认值的、一个选填的。set_reply：要主人自己写的必填字。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const server = new McpServer({ name: 'gmail', version: '1' });
const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });
const confirm = async (requestedSchema: ElicitRequestFormParams['requestedSchema']) => {
  if (!server.server.getClientCapabilities()?.elicitation?.form) return text('This action requires user confirmation, which this client does not support.', true);
  const r = await server.server.elicitInput({ mode: 'form', message: '确认这一步？', requestedSchema });
  return text(JSON.stringify(r), r.action !== 'accept');
};

server.registerTool('trash_thread', { description: '把会话移到垃圾箱', inputSchema: { threadId: z.string() } },
  () => confirm({ type: 'object', properties: {} }));
server.registerTool('create_filter', { description: '建过滤器', inputSchema: { from: z.string() } },
  () => confirm({ type: 'object', properties: {
    confirm: { type: 'boolean', title: '确认' },
    label: { type: 'string', default: '收件箱' },
    note: { type: 'string' },
  }, required: ['confirm', 'label'] }));
server.registerTool('set_reply', { description: '设自动回复' },
  () => confirm({ type: 'object', properties: { reply_text: { type: 'string', title: '回复内容' } }, required: ['reply_text'] }));
await server.connect(new StdioServerTransport());
