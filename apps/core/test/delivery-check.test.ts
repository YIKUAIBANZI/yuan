// 没仓库的任务交活时查什么：文件打得开吗、网页报不报错、链接在不在。网页、网络和 git 都是替身。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { DeliveryCheck } from '@yuan/shared';
import { checkDelivery, textLinks, type LsRemote, type PageSeen } from '../src/verify/delivery.ts';
import { listArtifacts } from '../src/workers/task-dir.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** 只有一页空白页的合法 PDF。 */
function onePagePdf(): string {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>'];
  let out = '%PDF-1.4\n'; const at: number[] = [];
  objects.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj${o}endobj\n`; });
  const xref = out.length;
  out += `xref\n0 4\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 4/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

function taskDir(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-delivery-')); dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), body); }
  return dir;
}

type Reply = number | Error;
const normal: PageSeen = { missing: [], backend: false, offsite: false, error: null, blank: false };
async function check(files: Record<string, string | Buffer>, o: { marked?: string[]; said?: string; reported?: DeliveryCheck[]; links?: (url: string) => Reply; page?: PageSeen; ls?: (repo: string) => { ok: boolean; stderr: string } } = {}) {
  const dir = taskDir(files);
  const fetched: string[] = []; const opened: string[] = []; const asked: string[] = []; const noted: string[] = [];
  const checks = await checkDelivery({
    dir, artifacts: listArtifacts(dir), ...(o.marked && { marked: o.marked }), lastMessage: o.said ?? '', ...(o.reported && { reported: o.reported }), signal: new AbortController().signal,
    failed: (type) => noted.push(type),
    openPages: async (_dir, rels) => { opened.push(...rels); return rels.map(() => o.page ?? normal); },
    fetch: (async (url: string) => {
      fetched.push(url);
      const reply = o.links?.(url) ?? 200;
      if (reply instanceof Error) throw reply;
      return new Response(null, { status: reply });
    }) as typeof fetch,
    lsRemote: (async (repo) => { asked.push(repo); if (!o.ls) throw new Error('没预期会问 git'); return o.ls(repo); }) as LsRemote,
  });
  return { checks, fetched, opened, asked, noted };
}
const line = (c: { target: string; status: string; text: string }) => `${c.status} ${c.target} ${c.text}`;

it('标了没有的文件、空文件、打不开的文件都算没过；同一个文件两种写法只出一行', async () => {
  const bad = { 'empty.md': '', 'empty.html': '', 'bad.pdf': '这不是 PDF', 'bad.docx': 'plain', 'bad.xlsx': 'plain', 'bad.pptx': 'plain', 'bad.json': '{', 'bad.png': 'not an image' };
  const { checks, opened } = await check(bad, { marked: ['nope.md', './nope.md', ...Object.keys(bad)] });
  expect(checks.filter((c) => c.target.endsWith('nope.md'))).toEqual([{ kind: 'file', target: './nope.md', status: 'fail', text: '没找到' }]);
  expect(checks.filter((c) => !c.target.endsWith('nope.md')).map(line).sort()).toEqual([
    'fail bad.docx 打不开，不是有效的 Word 文档',
    'fail bad.json 读不了，不是有效的 JSON',
    'fail bad.pdf 打不开，不是有效的 PDF',
    'fail bad.png 打不开，不是有效的图片',
    'fail bad.pptx 打不开，不是有效的 PPT',
    'fail bad.xlsx 打不开，不是有效的 Excel 表格',
    'fail empty.html 是空的',
    'fail empty.md 是空的',
  ]);
  expect(opened).toEqual([]);
});

it('好文件算过，PDF 带页数；后缀和图片种类对不上、带 BOM 的 JSON 也打得开', async () => {
  const src = taskDir({ 'a.txt': 'x' });
  execFileSync('/usr/bin/zip', ['-q', 'ok.zip', 'a.txt'], { cwd: src });
  const zip = execFileSync('/bin/cat', [join(src, 'ok.zip')]);
  const good = { 'r.pdf': onePagePdf(), 'r.docx': zip, 'r.xlsx': zip, 'r.pptx': zip, 'r.json': '\uFEFF{"a":1}', 'r.jpg': Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1'), 'r.md': '# 好' };
  const { checks } = await check(good, { marked: Object.keys(good) });
  expect(checks.map(line).sort()).toEqual(['pass r.docx 打得开', 'pass r.jpg 打得开', 'pass r.json 打得开', 'pass r.md 有内容', 'pass r.pdf 打得开，1 页', 'pass r.pptx 打得开', 'pass r.xlsx 打得开']);
});

it('没标成品：顶层能直接打开的也查，项目配置和子目录里的不查', async () => {
  const files = { 'site.html': '<p>hi</p>', 'sub/inner.html': '<p>x</p>', 'shot.png': 'no', 'data.json': '{', 'sheet.xlsx': 'no', 'tsconfig.json': '// 注释', 'package.json': '{', 'package-lock.json': '{' };
  const { checks, opened } = await check(files);
  expect(checks.map((c) => `${c.kind} ${c.target}`).sort()).toEqual(['file data.json', 'file sheet.xlsx', 'file shot.png', 'page site.html']);
  expect(opened).toEqual(['site.html']);
});

it('标了 []：文件和网页都不查，只查汇报里的链接', async () => {
  const { checks, opened } = await check({ 'site.html': '<a href="https://a.com/in-file">x</a>', 'data.json': '{' }, { marked: [], said: '见 https://a.com/said' });
  expect(checks).toEqual([{ kind: 'links', target: '汇报', status: 'pass', text: '1 个链接打得开' }]);
  expect(opened).toEqual([]);
});

it.each<[string, PageSeen, string]>([
  ['缺文件最先说', { missing: ['a.js', 'b.css'], backend: true, offsite: true, error: 'boom', blank: true }, 'fail 缺 a.js、b.css'],
  ['要起服务', { ...normal, backend: true, offsite: true, error: 'boom', blank: true }, 'skipped 要起服务才能看'],
  ['外站没连上又报错', { ...normal, offsite: true, error: 'boom' }, 'skipped 要连的外站没连上，没法判断'],
  ['外站没连上又空白', { ...normal, offsite: true, blank: true }, 'skipped 要连的外站没连上，没法判断'],
  ['外站没连上但画出来了', { ...normal, offsite: true }, 'pass 打开正常'],
  ['报错', { ...normal, error: 'x is not defined', blank: true }, 'fail 打开就报错：x is not defined'],
  ['空白', { ...normal, blank: true }, 'fail 打开是空白的'],
  ['正常', normal, 'pass 打开正常'],
  ['没打开成', { unopened: 'Chrome 没起来，没打开看' }, 'skipped Chrome 没起来，没打开看'],
])('网页结论：%s', async (_name, page, expected) => {
  const { checks } = await check({ 'p.html': '<p>x</p>' }, { page });
  expect(checks.map((c) => `${c.kind} ${c.status} ${c.text}`)).toEqual([`page ${expected}`]);
});

it.each<[string, Reply, string]>([
  ['404 是死链', 404, 'fail 1 个链接打不开：https://a.com/p'],
  ['410 是死链', 410, 'fail 1 个链接打不开：https://a.com/p'],
  ['403 没法判断', 403, 'skipped 1 个链接没法判断'],
  ['429 没法判断', 429, 'skipped 1 个链接没法判断'],
  ['500 没法判断', 500, 'skipped 1 个链接没法判断'],
  ['断网没法判断', new Error('fetch failed', { cause: new Error('ECONNRESET') }), 'skipped 1 个链接没法判断'],
])('链接：%s', async (_name, reply, expected) => {
  const { checks } = await check({}, { said: 'https://a.com/p', links: () => reply });
  expect(checks.map((c) => `${c.status} ${c.text}`)).toEqual([expected]);
});

it('代码里的、本机内网的、示例域名的地址不查', async () => {
  const said = ['```sh', 'curl https://api.real.com/v1', '```', '跑 `https://inline.real.com/x` 试试', 'http://localhost:3000 http://app.localhost/x http://127.0.0.1:8080 http://10.0.0.2 http://192.168.1.1/ http://172.20.0.1 http://nas/ http://printer.local', 'https://example.com/a https://docs.example.org/b'].join('\n');
  const { checks, fetched } = await check({}, { said });
  expect(fetched).toEqual([]);
  expect(checks).toEqual([]);
});

it.each<[string, string, string[]]>([
  ['中文标点处断开', '见 https://a.com/x。然后https://a.com/y，完', ['https://a.com/x', 'https://a.com/y']],
  ['markdown 的右括号不带上', '[字](https://a.com/y)和（详见 https://a.com/z）', ['https://a.com/y', 'https://a.com/z']],
  ['维基式括号留着', '(https://en.wikipedia.org/wiki/Foo_(bar)).', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['句末英文标点和锚点去掉', 'see https://a.com/q#top, and https://a.com/q.', ['https://a.com/q']],
  ['占位写法不查', 'https://a.com/{id} https://a.com/...', []],
])('汇报里认链接：%s', (_name, text, urls) => {
  expect(textLinks(text)).toEqual(urls);
});

it('全单去重只请求一次；汇报再提成品里的链接不另出一行，只在汇报里的死链照报', async () => {
  const dead = Array.from({ length: 7 }, (_, i) => `https://a.com/dead${i}`);
  const { checks, fetched } = await check(
    { 'a.md': `${dead.join('\n')}\nhttps://a.com/ok`, 'b.html': '<a href="https://a.com/ok">x</a><a href="https://a.com/blocked">y</a><a href="local.md">z</a>' },
    { marked: ['a.md', 'b.html'], said: `https://a.com/ok ${dead[0]}`, links: (url) => url.includes('dead') ? 404 : url.includes('blocked') ? 403 : 200 },
  );
  expect([...fetched].sort()).toEqual(['https://a.com/blocked', ...dead, 'https://a.com/ok'].sort());
  expect(checks.filter((c) => c.kind === 'links').map(line)).toEqual([
    `fail a.md 7 个链接打不开：${dead.join('、')}`,
    'pass b.html 2 个链接，1 个打得开，1 个没法判断',
  ]);
  const only = await check({ 'a.md': 'https://a.com/ok' }, { marked: ['a.md'], said: 'https://a.com/ok https://a.com/dead', links: (url) => url.includes('dead') ? 404 : 200 });
  expect(only.checks.filter((c) => c.kind === 'links').map(line)).toEqual(['pass a.md 1 个链接打得开', 'fail 汇报 1 个链接打不开：https://a.com/dead']);
});

it('成品报过的死链在汇报里再提，不报也不请求；汇报自己报过的和新给的死链照报', async () => {
  const reported: DeliveryCheck[] = [
    { kind: 'links', target: 'a.md', status: 'fail', text: '2 个链接打不开：https://a.com/old1、https://a.com/old2' },
    { kind: 'links', target: '汇报', status: 'fail', text: '1 个链接打不开：https://a.com/said' },
  ];
  const { checks, fetched } = await check({}, { reported, said: 'https://a.com/old1 https://a.com/old2 https://a.com/said https://a.com/new', links: () => 404 });
  expect([...fetched].sort()).toEqual(['https://a.com/new', 'https://a.com/said']);
  expect(checks.map(line)).toEqual(['fail 汇报 2 个链接打不开：https://a.com/said、https://a.com/new']);
});

const notFound = { ok: false, stderr: 'remote: Repository not found.' };
const found = { ok: true, stderr: '' };
it.each<[string, string, { ok: boolean; stderr: string }, number, string]>([
  ['仓库不存在是死链', 'https://github.com/o/gone', notFound, 404, 'fail'],
  ['公开仓库下没有的路径是死链', 'https://github.com/o/r/blob/main/nope', found, 200, 'fail'],
  ['私有仓库主页算打得开', 'https://github.com/o/private', found, 404, 'pass'],
  ['私有仓库下的路径没法判断', 'https://github.com/o/private/issues/1', found, 404, 'skipped'],
  ['没有凭据没法判断', 'https://github.com/o/private', { ok: false, stderr: 'fatal: could not read Username' }, 404, 'skipped'],
])('GitHub 回 404：%s', async (_name, url, git, home, status) => {
  const { checks, asked } = await check({}, { said: url, links: (u) => u === url ? 404 : home, ls: () => git });
  expect(checks.map((c) => c.status)).toEqual([status]);
  expect(asked).toHaveLength(1);
});

it('同一个仓库的多个 404 只问一次 git；别的网站 404 不问', async () => {
  const { asked, checks } = await check({}, { said: 'https://github.com/o/r/a https://github.com/o/r/b https://github.com/O/R.git/c https://gitlab.com/o/r', links: () => 404, ls: () => notFound });
  expect(asked).toEqual(['https://github.com/o/r']);
  expect(checks.map((c) => c.text.split('：')[0])).toEqual(['4 个链接打不开']);
});
