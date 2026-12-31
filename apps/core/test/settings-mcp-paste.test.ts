import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parsePaste } from '../src/settings/mcp-paste.ts';

const paste = (text: string, taken: string[] = [], own?: { name?: string; token?: string }) => parsePaste(text, (name) => taken.includes(name), own);
const names = (text: string, taken: string[] = []) => { const r = paste(text, taken); return typeof r === 'string' ? r : r.map((s) => s.name); };
const UNKNOWN = '无法识别，请粘贴链接、命令或 JSON 配置';

it('裸链接：存成远端地址，名字取主机里有辨识度的那段', () => {
  expect(paste('  https://mcp.notion.com/mcp\n')).toEqual([{ name: 'notion', spec: { url: 'https://mcp.notion.com/mcp', headers: {} } }]);
  expect(names('https://docs.mcp.cloudflare.com/sse')).toEqual(['cloudflare']);
});

it('IP 地址的链接叫 mcp，不拿数字当名字', () => {
  expect(names('http://127.0.0.1:8931/mcp')).toEqual(['mcp']);
  expect(names('http://127.0.0.1:8931/mcp\nhttp://192.168.1.5/mcp')).toEqual(['mcp', 'mcp2']);
});

it('JSON：mcpServers、servers、按名字排的一个对象、光一台的对象都认，一次能贴几台', () => {
  const two = { a: { command: 'x' }, b: { url: 'https://x.dev/mcp', transport: 'sse' } };
  const out = [{ name: 'a', spec: { command: 'x', args: [], env: {} } }, { name: 'b', spec: { url: 'https://x.dev/mcp', headers: {} } }];
  for (const text of [{ mcpServers: two }, { servers: two }, two]) expect(paste(JSON.stringify(text))).toEqual(out);
  expect(paste(JSON.stringify({ command: 'uvx', args: ['mcp-server-fetch'] }))).toEqual([{ name: 'fetch', spec: { command: 'uvx', args: ['mcp-server-fetch'], env: {} } }]);
  expect(paste('{"mcpServers": {}}')).toBe('配置中没有服务');
  expect(paste('{"mcpServers": {"bad": {"args": []}}}')).toBe('bad 的格式无法识别，需要包含 command 或 url');
});

it('一行命令：引号、反斜杠续行、$ 提示符、前置环境变量、~', () => {
  expect(paste('$ API_KEY=k-1 MODE="a b" npx -y \\\n  @upstash/context7-mcp@latest --root ~/notes --title \'我的 笔记\'')).toEqual([{
    name: 'context7',
    spec: { command: 'npx', args: ['-y', '@upstash/context7-mcp@latest', '--root', `${homedir()}/notes`, '--title', '我的 笔记'], env: { API_KEY: 'k-1', MODE: 'a b' } },
  }]);
  expect(names('npx -y @modelcontextprotocol/server-filesystem /tmp')).toEqual(['filesystem']);
});

it('claude mcp add：名字照抄；远端带请求头，本地带环境变量，-- 后面原样归命令', () => {
  expect(paste('claude mcp add --transport http gh https://api.example.com/mcp --header "Authorization: Bearer t-1"'))
    .toEqual([{ name: 'gh', spec: { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer t-1' } } }]);
  expect(paste('claude mcp add -t stdio -s user airtable --env AIRTABLE_API_KEY=k-2 -- npx -y airtable-mcp-server --port 1'))
    .toEqual([{ name: 'airtable', spec: { command: 'npx', args: ['-y', 'airtable-mcp-server', '--port', '1'], env: { AIRTABLE_API_KEY: 'k-2' } } }]);
});

it('claude mcp add-json 和 codex mcp add 也认', () => {
  expect(paste(`claude mcp add-json weather '{"type":"http","url":"https://w.example.com/mcp"}'`))
    .toEqual([{ name: 'weather', spec: { url: 'https://w.example.com/mcp', headers: {} } }]);
  expect(paste('codex mcp add context7 -- npx -y @upstash/context7-mcp'))
    .toEqual([{ name: 'context7', spec: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: {} } }]);
  expect(paste('codex mcp add docs --url https://developers.openai.com/mcp'))
    .toEqual([{ name: 'docs', spec: { url: 'https://developers.openai.com/mcp', headers: {} } }]);
});

it('重名就加数字，同一次贴的两台之间也不撞', () => {
  expect(names('https://mcp.notion.com/mcp', ['notion', 'notion2'])).toEqual(['notion3']);
  expect(names('npx -y mcp-server-fetch\nuvx mcp-server-fetch')).toEqual(['fetch', 'fetch2']);
});

it('给目录里那一家让位而加的数字，主人看到的还是原名', () => {
  expect(parsePaste('https://elsewhere.example.com/mcp', (name) => name === 'example' && 'catalog')).toMatchObject([{ name: 'example2', title: 'example' }]);
});

it('docker 命令里的 -e KEY=值 不会成了名字', () => {
  expect(paste('docker run -i --rm -e GITHUB_TOKEN=ghp_secret1 ghcr.io/github/github-mcp-server')).toMatchObject([{ name: 'github' }]);
  expect(paste('docker run -it -v /a:/b --env-file=/x --name foo mcp/notion')).toMatchObject([{ name: 'notion' }]);
});

it('主人起的中文名放进 title，服务名照链接起；配置里的中文名、带空格的名字同样', () => {
  expect(paste('https://mcp.notion.com/mcp', [], { name: '我的笔记' })).toEqual([{ name: 'notion', title: '我的笔记', spec: { url: 'https://mcp.notion.com/mcp', headers: {} } }]);
  expect(paste('{"mcpServers": {"天气": {"url": "https://w.example.com/mcp"}}}')).toMatchObject([{ name: 'example', title: '天气' }]);
  expect(paste('{"mcpServers": {"my notes": {"command": "x"}}}')).toMatchObject([{ name: 'my-notes', title: 'my notes' }]);
});

it('另填的访问令牌写成 Authorization: Bearer，盖掉贴进来的那个', () => {
  const text = '{"url": "https://w.example.com/mcp", "headers": {"authorization": "Bearer old", "X-Team": "7"}}';
  expect(paste(text, [], { token: 'tok-9' })).toMatchObject([{ spec: { headers: { 'X-Team': '7', Authorization: 'Bearer tok-9' } } }]);
  expect(JSON.stringify(paste(text, [], { token: 'tok-9' }))).not.toContain('Bearer old');
});

it('贴进来的 oauth、login 去掉', () => {
  expect(paste('{"mcpServers": {"remote": {"url": "https://example.com/mcp", "oauth": true, "login": "gh"}}}'))
    .toEqual([{ name: 'remote', spec: { url: 'https://example.com/mcp', headers: {} } }]);
});

it('单独一个单词、一句话认不出', () => {
  for (const text of ['notion', '帮我接一下 Notion', '{坏的 JSON']) expect(paste(text), text).toBe(UNKNOWN);
});

it.runIf(process.platform === 'win32')('Windows 的路径不加引号也原样认；~\\ 换成主目录；名字不带 .cmd', () => {
  expect(paste('C:\\tools\\notes-mcp.exe --dir ~\\notes "D:\\我的 笔记"')).toMatchObject([{ name: 'notes', spec: { command: 'C:\\tools\\notes-mcp.exe', args: ['--dir', join(homedir(), 'notes'), 'D:\\我的 笔记'] } }]);
  expect(paste('npx.cmd -y @acme/weather-mcp')).toMatchObject([{ name: 'weather', spec: { command: 'npx.cmd' } }]);
});
