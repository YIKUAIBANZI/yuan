// 假笔记 MCP 服务（stdio）：三个工具都回带参数的话，每次被调用往 FAKE_NOTES_LOG 追加一行，测试拿它断言「没被执行」。
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'notes', version: '1' });
const answer = (tool: string) => (args: Record<string, unknown>) => {
  appendFileSync(process.env.FAKE_NOTES_LOG as string, `${JSON.stringify({ tool, args })}\n`);
  return { content: [{ type: 'text' as const, text: `${tool}: ${JSON.stringify(args)}` }] };
};
server.registerTool('search_notes', { description: '搜笔记', inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } }, answer('search_notes'));
server.registerTool('create_note', { description: '建笔记', inputSchema: { title: z.string() } }, answer('create_note'));
server.registerTool('send_message', { description: '发消息', inputSchema: { to: z.string(), text: z.string() } }, answer('send_message'));
await server.connect(new StdioServerTransport());
