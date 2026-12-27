// 假 gmail MCP 服务（stdio）：一个只读的搜索、一个发信；每次被调用往 FAKE_GMAIL_LOG 追加一行。
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'gmail', version: '1' });
const answer = (tool: string) => (args: Record<string, unknown>) => {
  appendFileSync(process.env.FAKE_GMAIL_LOG as string, `${JSON.stringify({ tool, args })}\n`);
  return { content: [{ type: 'text' as const, text: `${tool}: ${JSON.stringify(args)}` }] };
};
server.registerTool('search_threads', { description: '搜邮件', inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } }, answer('search_threads'));
server.registerTool('send_email', { description: '发邮件', inputSchema: { to: z.string(), text: z.string() } }, answer('send_email'));
await server.connect(new StdioServerTransport());
