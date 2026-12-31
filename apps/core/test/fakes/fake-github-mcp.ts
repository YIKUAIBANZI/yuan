// 假 GitHub 连接器（stdio）：工具名和参数抄自 github/github-mcp-server 的 README；每次被调用往 FAKE_GITHUB_LOG 追加一行。
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'github', version: '1' });
const answer = (tool: string) => () => {
  appendFileSync(process.env.FAKE_GITHUB_LOG as string, `${tool}\n`);
  return { content: [{ type: 'text' as const, text: `${tool} 做了` }] };
};
const repo = { owner: z.string(), repo: z.string() };
const commit = { ...repo, branch: z.string(), message: z.string() };
server.registerTool('push_files', { description: 'Push files to repository', inputSchema: { ...commit, files: z.array(z.object({ path: z.string(), content: z.string() })) } }, answer('push_files'));
server.registerTool('create_or_update_file', { description: 'Create or update file', inputSchema: { ...commit, path: z.string(), content: z.string() } }, answer('create_or_update_file'));
server.registerTool('delete_file', { description: 'Delete file', inputSchema: { ...commit, path: z.string() } }, answer('delete_file'));
server.registerTool('create_branch', { description: 'Create branch', inputSchema: { ...repo, branch: z.string() } }, answer('create_branch'));
await server.connect(new StdioServerTransport());
