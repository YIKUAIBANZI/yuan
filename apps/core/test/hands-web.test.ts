import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { clearWebCache, webTools } from '../src/agent/hands/web.ts';
import { call, handsEnv } from './hands-fixture.ts';

let server: Server;
let base: string;
let seen: { path: string; headers: IncomingMessage['headers']; body?: Record<string, unknown> }[] = [];
let braveStatus = 200;
let tavilyStatus = 200;
let hits = 0;

const lastTo = (prefix: string) => {
  const found = seen.findLast((s) => s.path.startsWith(prefix));
  if (!found) throw new Error(`没收到 ${prefix} 请求`);
  return found;
};

const PDF = (() => {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 18 Tf 20 50 Td (Hello PDF world) Tj ET';
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
})();

const HTML = `<html><head><title>文档</title><script>evil()</script></head><body>
<nav><a href="/x">导航链接ZZZ</a></nav>
<article><h1>安装说明</h1><p>${'这是一段足够长的正文，讲怎么安装和使用。'.repeat(12)}</p>
<ul><li>第一项</li><li>第二项</li></ul>
<table><thead><tr><th>名称</th><th>额度</th></tr></thead><tbody><tr><td>免费版</td><td>100</td></tr></tbody></table>
<pre><code>npm install yuan</code></pre></article>
<footer>页脚版权YYY</footer></body></html>`;

beforeAll(async () => {
  server = createServer((q, r) => {
    let raw = '';
    q.on('data', (c) => { raw += c; });
    q.on('end', () => {
      const path = q.url ?? '';
      seen.push({ path, headers: q.headers, body: raw ? JSON.parse(raw) : undefined });
      const json = (status: number, body: object) => { r.statusCode = status; r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(body)); };
      if (path.startsWith('/res/v1/web/search')) {
        if (braveStatus !== 200) return json(braveStatus, {});
        return json(200, { web: { results: [{ title: 'Brave标题', url: 'https://b.example', description: '摘要 <strong>乙</strong>', age: '2 days ago', meta_url: { hostname: 'b.example' } }] } });
      }
      if (path === '/search') {
        if (tavilyStatus !== 200) return json(tavilyStatus, {});
        return json(200, { results: [{ title: 'Tavily标题', url: 'https://t.example', content: '片段丙', published_date: '2026-11-01' }] });
      }
      if (path === '/v1/tools/search') return json(200, { results: [{ title: 'DeepSeek标题', url: 'https://a.example', snippet: '旧摘要', summary: '摘要甲', site_name: '甲站', date: null }] });
      if (path === '/extract') return json(200, { results: [{ url: 'x', raw_content: `# 抽取正文\n${'抽取到的内容。'.repeat(40)}` }], failed_results: [] });
      if (path === '/page') { r.setHeader('content-type', 'text/html; charset=utf-8'); return void r.end(HTML); }
      if (path === '/big') { r.setHeader('content-type', 'text/plain'); return void r.end('字'.repeat(50_000)); }
      if (path === '/count') { hits++; r.setHeader('content-type', 'text/plain'); return void r.end('once'); }
      if (path === '/pdf') { r.setHeader('content-type', 'application/pdf'); return void r.end(PDF); }
      if (path === '/img') { r.setHeader('content-type', 'image/png'); return void r.end('x'); }
      if (path === '/blocked') { r.statusCode = 403; return void r.end(); }
      if (path === '/shell') { r.setHeader('content-type', 'text/html; charset=utf-8'); return void r.end('<html><head><script src="app.js"></script></head><body><div id="root">加载中</div></body></html>'); }
      r.statusCode = 404;
      r.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

beforeEach(() => {
  clearWebCache();
  seen = [];
  hits = 0;
  braveStatus = 200;
  tavilyStatus = 200;
  process.env.YUAN_BRAVE_KEY = 'k-brave';
  process.env.YUAN_TAVILY_KEY = 'k-tavily';
  process.env.YUAN_DEEPSEEK_SEARCH_KEY = 'k-deepseek';
});
afterAll(() => {
  delete process.env.YUAN_BRAVE_KEY;
  delete process.env.YUAN_TAVILY_KEY;
  delete process.env.YUAN_DEEPSEEK_SEARCH_KEY;
});

const tools = (deepseekBase = base) => {
  const { env } = handsEnv();
  env.config.search.brave.base_url = base;
  env.config.search.tavily.base_url = base;
  env.config.search.deepseek.base_url = deepseekBase;
  return webTools(env);
};

it('读网页：去掉导航页脚，标题列表表格代码块都还在', async () => {
  const out = await call(tools(), 'web_fetch', { url: `${base}/page` });
  expect(out).not.toContain('ZZZ');
  expect(out).not.toContain('YYY');
  expect(out).not.toContain('evil');
  expect(out).toContain('# 安装说明');
  expect(out).toContain('第一项');
  expect(out).toMatch(/\|\s*名称\s*\|\s*额度\s*\|/);
  expect(out).toMatch(/\|\s*免费版\s*\|\s*100\s*\|/);
  expect(out).toContain('```');
  expect(out).toContain('npm install yuan');
  expect(lastTo('/page').headers['user-agent']).toContain('Chrome');
});

it('读网页：5 万字先回前 2 万字和下一个 start，带 start 再读拿到后面', async () => {
  const t = tools();
  const first = await call(t, 'web_fetch', { url: `${base}/big` });
  expect(first).toContain(`${base}/big`);
  expect(first).toContain('共 50000 字，本次 0–20000');
  expect(first).toContain('没读完，接着读用 start=20000');
  const second = await call(t, 'web_fetch', { url: `${base}/big`, start: 20_000 });
  expect(second).toContain('本次 20000–40000');
  const last = await call(t, 'web_fetch', { url: `${base}/big`, start: 40_000 });
  expect(last).toContain('本次 40000–50000');
  expect(last).not.toContain('没读完');
});

it('读网页：PDF 读出文字并按页标注', async () => {
  const out = await call(tools(), 'web_fetch', { url: `${base}/pdf` });
  expect(out).toContain('第 1 页');
  expect(out).toContain('Hello PDF world');
});

it('读网页：非文字报错', async () => {
  await expect(call(tools(), 'web_fetch', { url: `${base}/img` })).rejects.toThrow('不是文字');
});

it('读网页：直连 403 走 Tavily 抽取拿到正文；没配 key 报读不了', async () => {
  const out = await call(tools(), 'web_fetch', { url: `${base}/blocked` });
  expect(out).toContain('抽取正文');
  expect(lastTo('/extract').body).toMatchObject({ format: 'markdown', extract_depth: 'advanced' });
  delete process.env.YUAN_TAVILY_KEY;
  clearWebCache();
  await expect(call(tools(), 'web_fetch', { url: `${base}/blocked` })).rejects.toThrow('挡机器读取');
});

it('读网页：要跑脚本的空壳走 Tavily 抽取；没配 key 就把页面上那几个字照原样给', async () => {
  expect(await call(tools(), 'web_fetch', { url: `${base}/shell` })).toContain('抽取正文');
  delete process.env.YUAN_TAVILY_KEY;
  clearWebCache();
  expect(await call(tools(), 'web_fetch', { url: `${base}/shell` })).toContain('加载中');
});

it('读网页：404 报错带「别猜路径」', async () => {
  await expect(call(tools(), 'web_fetch', { url: `${base}/nope` })).rejects.toThrow('别猜路径');
});

it('读网页：同一地址 15 分钟内读两次只发一次请求', async () => {
  const t = tools();
  await call(t, 'web_fetch', { url: `${base}/count` });
  await call(t, 'web_fetch', { url: `${base}/count` });
  expect(hits).toBe(1);
});

it('搜索：先用 brave，带 key 和时效，结果在数据块里，来源提示在块外', async () => {
  const out = await call(tools(), 'web_search', { query: '天气', freshness: 'day', count: 3 });
  const req = lastTo('/res/v1/web/search');
  expect(req.headers['x-subscription-token']).toBe('k-brave');
  expect(req.path).toContain('freshness=pd');
  expect(req.path).toContain('count=3');
  expect(out).toContain('<yuan_data kind="web_search">\n搜索后端：brave');
  expect(out).toContain('Brave标题');
  expect(out).toContain('b.example · 2 days ago');
  expect(out).toContain('摘要 乙');
  const [inside, after] = out.split('</yuan_data>');
  expect(inside).not.toContain('回答末尾列出标题和链接');
  expect(after).toContain('用了哪几条，回答末尾列出标题和链接。');
});

it('搜索：brave 回 500 换 tavily；三家全挂报 brave 的错', async () => {
  braveStatus = 500;
  const out = await call(tools(), 'web_search', { query: 'x' });
  expect(out).toContain('搜索后端：tavily');
  expect(out).toContain('Tavily标题');
  clearWebCache();
  tavilyStatus = 500;
  // DeepSeek 也让它挂：指向一个打不开的地址。
  await expect(call(tools('http://127.0.0.1:9'), 'web_search', { query: 'x' })).rejects.toThrow('brave 搜索失败：HTTP 500');
});

it('搜索：只配了 DeepSeek 的 key 就直接用 DeepSeek', async () => {
  delete process.env.YUAN_BRAVE_KEY;
  delete process.env.YUAN_TAVILY_KEY;
  const out = await call(tools(), 'web_search', { query: 'x' });
  expect(out).toContain('搜索后端：deepseek');
  expect(out).toContain('DeepSeek标题');
  expect(seen.some((s) => s.path.startsWith('/res/v1') || s.path === '/search')).toBe(false);
});

it('搜索：一个 key 都没配时给出怎么配', async () => {
  delete process.env.YUAN_BRAVE_KEY;
  delete process.env.YUAN_TAVILY_KEY;
  delete process.env.YUAN_DEEPSEEK_SEARCH_KEY;
  await expect(call(tools(), 'web_search', { query: 'x' })).rejects.toThrow(/设置 → 连接器.*Brave 或 Tavily/);
});

it('搜索：限站在三家请求里各按各的方式出现', async () => {
  const domains = ['docs.x.ai', 'x.ai'];
  await call(tools(), 'web_search', { query: '额度', domains });
  expect(decodeURIComponent(lastTo('/res/v1/web/search').path.replace(/\+/g, ' '))).toContain('额度 site:docs.x.ai OR site:x.ai');

  braveStatus = 500;
  clearWebCache();
  await call(tools(), 'web_search', { query: '额度', domains });
  expect(lastTo('/search').body?.include_domains).toEqual(domains);

  clearWebCache();
  delete process.env.YUAN_BRAVE_KEY;
  delete process.env.YUAN_TAVILY_KEY;
  await call(tools(), 'web_search', { query: '额度', domains });
  expect(lastTo('/v1/tools/search').body?.query).toBe('额度 site:docs.x.ai OR site:x.ai');
});

it('搜索：DeepSeek 的限站和时效写成 site: / after:，查询不超过 128 字', async () => {
  delete process.env.YUAN_BRAVE_KEY;
  delete process.env.YUAN_TAVILY_KEY;
  await call(tools(), 'web_search', { query: '问'.repeat(200), domains: ['docs.x.ai', 'x.ai'], freshness: 'week' });
  const req = lastTo('/v1/tools/search');
  expect(req.headers.authorization).toBe('Bearer k-deepseek');
  const sent = String(req.body?.query);
  const after = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  expect(sent.length).toBeLessThanOrEqual(128);
  expect(sent.endsWith(` site:docs.x.ai OR site:x.ai after:${after}`)).toBe(true);
  expect(req.body?.count).toBe(5);
});
