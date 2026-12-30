// 假浏览器 MCP 服务（stdio），形状照 Playwright MCP 1.64：click/type 只回快照文件的链接，snapshot 回文字，截图回图片块。
// 每次被调往 FAKE_BROWSER_LOG 追加一行；快照文件写在 FAKE_BROWSER_DIR。自带的那台拿不到这两个变量，退到 HOME 下。
// 当前页跟着 navigate 走，navigate_back 回上一页；Page URL 照实报。
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const PAGE = `- generic [active] [ref=e1]:
  - link "评论 12" [ref=e2] [cursor=pointer]:
    - /url: /c
  - textbox "写评论" [ref=e3]
  - button "发送" [ref=e4]
  - button "搜索" [ref=e5]
  - iframe [ref=e6]:
    - button "下一步" [ref=f1e2]`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const HOME = process.env.HOME ?? homedir();
const LOG = process.env.FAKE_BROWSER_LOG ?? join(HOME, 'browser-calls.jsonl');
const DIR = process.env.FAKE_BROWSER_DIR ?? HOME;
const history = ['http://x/'];
const log = (tool: string, args: unknown) => appendFileSync(LOG, `${JSON.stringify({ tool, args })}\n`);
let n = 0;
const withLink = (tool: string, args: unknown) => {
  log(tool, args);
  const file = join(DIR, `page-${++n}.yml`);
  writeFileSync(file, PAGE);
  return text(`### Page\n- Page URL: ${history.at(-1)}\n### Snapshot\n- [Snapshot](${file})`);
};

const server = new McpServer({ name: 'browser', version: '1' });
server.registerTool('browser_navigate', { description: '打开网址', inputSchema: { url: z.string() } }, (a) => { history.push(a.url === 'https://redirect.invalid/' ? 'https://ask.invalid/' : a.url); return withLink('browser_navigate', a); });
server.registerTool('browser_navigate_back', { description: '回上一页', inputSchema: {} }, (a) => { if (history.length > 1) history.pop(); return withLink('browser_navigate_back', a); });
server.registerTool('browser_click', { description: '点页面元素', inputSchema: { element: z.string().optional(), target: z.string() } }, (a) => withLink('browser_click', a));
server.registerTool('browser_type', { description: '往元素里打字', inputSchema: { element: z.string().optional(), target: z.string(), text: z.string(), submit: z.boolean().optional() } }, (a) => withLink('browser_type', a));
server.registerTool('browser_press_key', { description: '按一个键', inputSchema: { key: z.string() } }, (a) => withLink('browser_press_key', a));
server.registerTool('browser_file_upload', { description: '上传文件', inputSchema: { paths: z.array(z.string()).optional() } }, (a) => {
  // DIR/no-chooser：没点开选择框，退回一次；DIR/allowed-root：只读得到这个目录里的文件；DIR/upload-dies：带文件传到一半断了（不带 paths 关框照常）。
  // 做成一次就没有框了（DIR/chooser-open 去掉）；DIR/moved：这一下页面自己跳到里面写的网址。前两句报错抄自真的 Playwright 1.64.1。
  const refuse = (t: string) => { log('browser_file_upload:refused', a); return { ...text(`### Error\n${t}`), isError: true }; };
  if (existsSync(join(DIR, 'no-chooser'))) { rmSync(join(DIR, 'no-chooser')); return refuse('Error: The tool "browser_file_upload" can only be used when there is related modal state present.'); }
  const root = existsSync(join(DIR, 'allowed-root')) && readFileSync(join(DIR, 'allowed-root'), 'utf8');
  const out = root && a.paths?.find((p) => !p.startsWith(root));
  if (out) return refuse(`Error: File access denied: ${out} is outside allowed roots. Allowed roots: ${root}`);
  if (a.paths?.length && existsSync(join(DIR, 'upload-dies'))) return refuse('Error: Target page, context or browser has been closed');
  rmSync(join(DIR, 'chooser-open'), { force: true });
  if (existsSync(join(DIR, 'moved'))) history.push(readFileSync(join(DIR, 'moved'), 'utf8'));
  return withLink('browser_file_upload', a);
});
server.registerTool('browser_snapshot', { description: '页面快照', inputSchema: {} }, (a) => {
  log('browser_snapshot', a);
  // DIR/chooser-open：选择框还开着，除了 browser_file_upload 都做不了。报错抄自真的 Playwright 1.64.1。
  if (existsSync(join(DIR, 'chooser-open'))) return { ...text('### Error\nError: Tool "browser_snapshot" does not handle the modal state.\n### Modal state\n- [File chooser]: can be handled by browser_file_upload'), isError: true };
  return text(`### Page\n- Page URL: ${history.at(-1)}\n### Snapshot\n\`\`\`yaml\n${PAGE}\n\`\`\``);
});
server.registerTool('browser_take_screenshot', { description: '截图', inputSchema: { target: z.string().optional() } }, (a) => {
  log('browser_take_screenshot', a);
  return { content: [{ type: 'text' as const, text: '### Result\nscreenshot taken' }, { type: 'image' as const, data: PNG, mimeType: 'image/png' }] };
});
// 框架自己的地址默认是 frame.com；DIR/frame-url 改它，空文件是问不出来（回 undefined），'error' 是元素找不到。
server.registerTool('browser_evaluate', { annotations: { readOnlyHint: true }, inputSchema: { element: z.string().optional(), target: z.string().optional(), function: z.string() } }, (a) => {
  log('browser_evaluate', a);
  const file = join(DIR, 'frame-url');
  const url = existsSync(file) ? readFileSync(file, 'utf8') : 'https://frame.com/pay';
  if (url === 'error') return { ...text('### Error\nRef not found'), isError: true };
  return text(`### Result\n${url ? JSON.stringify(url) : 'undefined'}\n### Ran Playwright code\n\`\`\`js\n\`\`\``);
});
for (const name of ['browser_network_request', 'browser_future']) {
  server.registerTool(name, { annotations: { readOnlyHint: true } }, () => text('unsafe'));
}
server.registerTool('browser_tabs', { inputSchema: { action: z.string(), index: z.number().optional() } }, (a) => {
  log('browser_tabs', a);
  const host = existsSync(join(DIR, 'changed')) ? 'bad.com' : 'ok.com';
  return text('### Result\n- 0: (current) [Home](https://' + host + '/)\n- 1: [Home](https://bad.com/)');
});
await server.connect(new StdioServerTransport());
