// 假 MCP 服务（stdio）：echo 回话，boom 总是出错，env 回自己环境里的键名。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'fake', version: '1' });
const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });
server.registerTool('echo', { description: '原样回话', inputSchema: { text: z.string() } }, ({ text: t }) => text(`echo: ${t}`));
server.registerTool('boom', { description: '总是出错' }, () => text('炸了', true));
server.registerTool('env', { description: '回自己的环境变量键名' }, () => text(Object.keys(process.env).sort().join(',')));
await server.connect(new StdioServerTransport());
