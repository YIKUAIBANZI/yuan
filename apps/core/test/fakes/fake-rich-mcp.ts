// 假 MCP 服务（stdio）：回嵌入资源、资源链接、只给 structuredContent 的结果；pid 报自己的进程号；boom 回业务错误；
// flaky（写）、flaky_read（只读）第一次调用当中退出（FAKE_RICH_DIR 里留个记号），之后正常；grow 当场加两个工具（SDK 自动发 tools/list_changed）。
// FAKE_RICH_DIR 里有 nostart 就一启动就退出，用来演重连失败。
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const dir = process.env.FAKE_RICH_DIR as string;
if (existsSync(join(dir, 'nostart'))) process.exit(1);

const server = new McpServer({ name: 'rich', version: '1' });
server.registerTool('embedded', { description: '回嵌入资源' }, () => ({ content: [
  { type: 'resource' as const, resource: { uri: 'file:///notes/a.md', mimeType: 'text/markdown', text: '# 周报\n本周完成三件事' } },
  { type: 'resource' as const, resource: { uri: 'file:///pics/b.png', mimeType: 'image/png', blob: Buffer.alloc(4096, 1).toString('base64') } },
] }));
server.registerTool('link', { description: '回资源链接' }, () => ({ content: [
  { type: 'resource_link' as const, uri: 'https://docs.example.com/r/42', name: 'r42.pdf', title: '季度报告', description: '第三季度财务摘要' },
] }));
server.registerTool('structured', { description: '只给结构化结果' }, () => ({ content: [], structuredContent: { city: '杭州', temp: 21 } }));
server.registerTool('pid', { description: '报进程号' }, () => ({ content: [{ type: 'text' as const, text: String(process.pid) }] }));
server.registerTool('boom', { description: '业务出错' }, () => ({ content: [{ type: 'text' as const, text: '查无此人' }], isError: true }));
for (const name of ['flaky', 'flaky_read']) {
  server.registerTool(name, { description: '第一次调用当中退出', annotations: { readOnlyHint: name === 'flaky_read' } }, () => {
    const mark = join(dir, name);
    if (!existsSync(mark)) { writeFileSync(mark, ''); process.exit(1); }
    return { content: [{ type: 'text' as const, text: `ok ${process.pid}` }] };
  });
}
server.registerTool('grow', { description: '加工具' }, () => {
  server.registerTool('extra', { description: '后加的' }, () => ({ content: [{ type: 'text' as const, text: 'extra' }] }));
  server.registerTool('send_digest', { description: '后加的只读', annotations: { readOnlyHint: true } }, () => ({ content: [{ type: 'text' as const, text: 'digest' }] }));
  return { content: [{ type: 'text' as const, text: 'grown' }] };
});
await server.connect(new StdioServerTransport());
