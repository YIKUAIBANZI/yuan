// 没仓库的任务交活时 core 亲手查三样：文件打得开吗、网页报不报错、链接在不在。只读成品；查不准的一律 skipped，不算没过。
import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { dirname, extname, join, parse, resolve, sep } from 'node:path';
import type { Page } from 'playwright';
import { getDocumentProxy } from 'unpdf';
import type { DeliveryCheck } from '@yuan/shared';
import { BROWSER_HEADERS } from '../agent/hands/page.ts';
import { platform } from '../platform/index.ts';
import { slashed } from '../platform/paths.ts';
import { selectDeliverables } from '../workers/deliverables.ts';
import type { Artifact } from '../workers/task-dir.ts';

/** 查的时候碰到的原始报错，交给调用方记日志。 */
type Failed = (type: string, error: unknown) => void;
type Result = Pick<DeliveryCheck, 'status' | 'text'>;
const pass = (text: string): Result => ({ status: 'pass', text });
const fail = (text: string): Result => ({ status: 'fail', text });
const skipped = (text: string): Result => ({ status: 'skipped', text });

const SHOWABLE = /\.(?:html?|png|jpe?g|gif|webp|svg|docx|xlsx|pptx|pdf|json)$/i;
// tsconfig 本来就能带注释，package.json 也不是交给主人看的。
const PROJECT_CONFIG = /^(?:[tj]sconfig|package)\b/i;
const HTML = /\.html?$/i;

/** 这一单的成品：工人标的；一个都没标时，顶层能直接打开看的也算。 */
export function pickDeliverables(artifacts: Artifact[], marked: string[] | undefined, dir: string): Artifact[] {
  const picked = new Set(selectDeliverables(artifacts, marked, dir));
  return artifacts.filter((f) => picked.has(f) || (marked === undefined && !f.rel.includes('/') && SHOWABLE.test(f.name) && !PROJECT_CONFIG.test(f.name)));
}

export async function checkDelivery(input: { dir: string; artifacts: Artifact[]; marked?: string[]; lastMessage: string; /** 这张票之前各轮查出来的。 */ reported?: DeliveryCheck[]; signal: AbortSignal; failed?: Failed; fetch?: typeof fetch; openPages?: OpenPages; lsRemote?: LsRemote }): Promise<DeliveryCheck[]> {
  const { dir, artifacts, marked, signal, failed = () => {} } = input;
  const picked = pickDeliverables(artifacts, marked, dir);
  const pages = picked.filter((f) => HTML.test(f.name) && f.size > 0).slice(0, PAGES_MAX);
  const files: DeliveryCheck[] = [];
  // ./a.md 和 a.md 是同一个。
  for (const [full, path] of new Map((marked ?? []).map((p) => [resolve(dir, p), p]))) if (!existsSync(full)) files.push({ kind: 'file', target: path, ...fail('没找到') });
  // 要打开看的网页只出 page 那一条。
  for (const f of picked) if (!pages.includes(f)) files.push({ kind: 'file', target: f.rel, ...await checkFile(f, signal, failed) });
  signal.throwIfAborted();

  const [seen, links] = await Promise.all([
    pages.length ? (input.openPages ?? openInChrome)(dir, pages.map((f) => f.rel), signal, failed) : [],
    checkLinks(picked, input.lastMessage, input.reported ?? [], input.fetch ?? fetch, input.lsRemote ?? lsRemote, signal, failed),
  ]);
  signal.throwIfAborted();
  return [...files, ...seen.map((page, i): DeliveryCheck => ({ kind: 'page', target: (pages[i] as Artifact).rel, ...judgePage(page) })), ...links];
}

// ---- 文件 ----

async function checkFile(f: Artifact, signal: AbortSignal, failed: Failed): Promise<Result> {
  if (f.size === 0) return fail('是空的');
  switch (extname(f.name).toLowerCase()) {
    case '.pdf': {
      try {
        const { numPages } = await getDocumentProxy(new Uint8Array(await readFile(f.path)));
        return numPages > 0 ? pass(`打得开，${numPages} 页`) : fail('一页都没有');
      } catch (error) {
        failed('delivery_pdf', error);
        return (error as Error).name === 'PasswordException' ? skipped('有密码，没法打开看') : fail('打不开，不是有效的 PDF');
      }
    }
    case '.docx': return office(f.path, 'Word 文档', signal, failed);
    case '.xlsx': return office(f.path, 'Excel 表格', signal, failed);
    case '.pptx': return office(f.path, 'PPT', signal, failed);
    case '.json': {
      try { JSON.parse((await readFile(f.path, 'utf8')).replace(/^\uFEFF/, '')); return pass('打得开'); }
      catch (error) { failed('delivery_json', error); return fail('读不了，不是有效的 JSON'); }
    }
    case '.png': case '.jpg': case '.jpeg': case '.gif': case '.webp': return await isImage(f.path) ? pass('打得开') : fail('打不开，不是有效的图片');
    default: return pass('有内容');
  }
}

// Office 三种都是 zip。
const office = async (path: string, what: string, signal: AbortSignal, failed: Failed): Promise<Result> => {
  const problem = await platform.files.zipProblem(path, signal);
  if (problem === null) return pass('打得开');
  failed('delivery_office', new Error(problem));
  return fail(`打不开，不是有效的 ${what}`);
};

// 后缀和内容对不上（png 存成 .jpg）照样打得开，所以认得出是哪种图就行。
async function isImage(path: string): Promise<boolean> {
  const file = await open(path);
  try {
    const head = (await file.read(Buffer.alloc(12), 0, 12, 0)).buffer.toString('latin1');
    return head.startsWith('\x89PNG') || head.startsWith('\xff\xd8\xff') || head.startsWith('GIF8') || (head.startsWith('RIFF') && head.endsWith('WEBP'));
  } finally { await file.close(); }
}

// ---- 网页 ----

const PAGES_MAX = 5;
const LAUNCH_MS = 60_000;
const PAGE_MS = 30_000;
/** 打开一页看到的。backend：本机接口没人应；offsite：外站的脚本或数据没拿到。unopened：没看成。 */
export type PageSeen = { missing: string[]; backend: boolean; offsite: boolean; error: string | null; blank: boolean } | { unopened: string };
export type OpenPages = (dir: string, rels: string[], signal: AbortSignal, failed: Failed) => Promise<PageSeen[]>;

function judgePage(p: PageSeen): Result {
  if ('unopened' in p) return skipped(p.unopened);
  if (p.missing.length) return fail(`缺 ${p.missing.join('、')}`);
  if (p.backend) return skipped('要起服务才能看');
  if (p.offsite && (p.error !== null || p.blank)) return skipped('要连的外站没连上，没法判断');
  if (p.error !== null) return fail(`打开就报错：${p.error}`);
  return p.blank ? fail('打开是空白的') : pass('打开正常');
}

// *.localhost 算安全来源，crypto.randomUUID 这类才和主人双击打开时一样能用；请求全被 route 接走，不会真连出去。
const ORIGIN = 'http://delivery.localhost';
const ASSETS = new Set(['script', 'stylesheet', 'image', 'font', 'media']);
const CALLS = new Set(['fetch', 'xhr']);
const SHOWS = `!!document.body && (document.body.innerText.trim() !== '' || [...document.querySelectorAll('*')].some((e) => {
  if (!e.shadowRoot && !e.matches('img,svg,canvas,video,iframe,input,textarea')) return false;
  const r = e.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
}))`;

const openInChrome: OpenPages = async (dir, rels, signal, failed) => {
  const { chromium } = await import('playwright');
  // 信号归 core 自己收尾，不让 Playwright 抢着退进程；core 退出时它照样会带走 Chrome。
  const launching = chromium.launch({ channel: platform.desktop({ dataDir: dir, env: process.env }).chrome.channel(), headless: true, timeout: LAUNCH_MS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  try {
    const browser = await until(launching, signal);
    const seen: PageSeen[] = [];
    for (const rel of rels) {
      try {
        const context = await until(browser.newContext({ serviceWorkers: 'block' }), signal);
        seen.push(await until(look(await until(context.newPage(), signal), dir, rel, failed), AbortSignal.any([signal, AbortSignal.timeout(PAGE_MS)])));
      } catch (error) {
        signal.throwIfAborted();
        failed('delivery_page', error);
        seen.push({ unopened: '没能打开完，没法判断' });
      }
    }
    return seen;
  } catch (error) {
    signal.throwIfAborted();
    failed('delivery_browser', error);
    return rels.map(() => ({ unopened: 'Chrome 没起来，没打开看' }));
  } finally {
    // 起不来的错上面记过了。被打断时不等它关完，补话和停止要马上接着走。
    const closing = launching.then((b) => b.close().catch((error: unknown) => failed('delivery_browser_close', error)), () => {});
    if (!signal.aborted) await closing;
  }
};

const until = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => new Promise((done, reject) => {
  const stop = () => reject(signal.reason as Error);
  if (signal.aborted) stop();
  signal.addEventListener('abort', stop, { once: true });
  work.then(done, reject).finally(() => signal.removeEventListener('abort', stop));
});

async function look(page: Page, dir: string, rel: string, failed: Failed): Promise<PageSeen> {
  const missing = new Set<string>(); let backend = false; let offsite = false; let error: string | null = null;
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = pathOf(request.url());
    const file = localFile(dir, dirname(rel), path);
    if (!file) {
      if (ASSETS.has(request.resourceType())) missing.add(path);
      if (CALLS.has(request.resourceType())) backend = true;
    }
    // 页面关掉时还在路上的请求会报错；不接住就成了没人管的 rejection。
    await route.fulfill(file ? { path: file } : { status: 404 }).catch((e: unknown) => failed('delivery_page_route', e));
  });
  const lost = (url: string, type: string) => {
    const { origin, hostname } = new URL(url);
    if (origin === ORIGIN) return;
    if (CALLS.has(type) && isLocal(hostname)) backend = true;
    else if (CALLS.has(type) || type === 'script') offsite = true;
  };
  page.on('requestfailed', (r) => lost(r.url(), r.resourceType()));
  page.on('response', (r) => { if (r.status() >= 400) lost(r.url(), r.request().resourceType()); });
  page.on('pageerror', (e) => { error ??= ((e.message || String(e)).split('\n')[0] as string).slice(0, 120); });
  await page.goto(`${ORIGIN}/${slashed(rel).split('/').map(encodeURIComponent).join('/')}`, { waitUntil: 'load', timeout: PAGE_MS });
  // 机器忙时画得慢，还空着就多等几拍再下结论。
  let shows = false;
  for (let n = 0; n < 8 && !shows; n++) { await page.waitForTimeout(500); shows = await page.evaluate<boolean>(SHOWS); }
  return { missing: [...missing], backend, offsite, error, blank: !shows };
}

function pathOf(url: string): string {
  const path = new URL(url).pathname.slice(1);
  // 文件名里真有 % 的解不开，照原样找。
  try { return decodeURIComponent(path); } catch { return path; }
}
/** 绝对路径先从任务目录找，再从网页自己那层找：打包出来的 dist/index.html 写的是 /assets/…。 */
function localFile(dir: string, pageDir: string, path: string): string | null {
  const root = realpathSync(dir);
  for (const candidate of [join(root, path), join(root, pageDir, path)]) {
    if (!existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (real.startsWith(root + sep) && statSync(real).isFile()) return real;
  }
  return null;
}

// ---- 链接 ----

const REPORT = '汇报';
const LINKS_MAX = 40;
const LINKS_AT_ONCE = 8;
const LINK_MS = 10_000;
const TEXT = /\.(?:md|markdown|txt)$/i;

async function checkLinks(picked: Artifact[], lastMessage: string, reported: DeliveryCheck[], get: typeof fetch, ls: LsRemote, signal: AbortSignal, failed: Failed): Promise<DeliveryCheck[]> {
  const sources: { target: string; urls: string[] }[] = [];
  for (const f of picked) {
    if (HTML.test(f.name)) sources.push({ target: f.rel, urls: await htmlLinks(await readFile(f.path, 'utf8')) });
    else if (TEXT.test(f.name)) sources.push({ target: f.rel, urls: textLinks(await readFile(f.path, 'utf8')) });
  }
  // 汇报里提到成品的链接、交代之前那几个死链留着还是删了，都不是又交了一个链接；只有汇报自己给的才查。
  const mentioned = new Set([...sources.flatMap((s) => s.urls), ...reported.filter((c) => c.kind === 'links' && c.status === 'fail' && c.target !== REPORT).flatMap((c) => c.text.slice(c.text.indexOf('：') + 1).split('、'))]);
  sources.push({ target: REPORT, urls: textLinks(lastMessage).filter((url) => !mentioned.has(url)) });

  const queue = [...new Set(sources.flatMap((s) => s.urls))].slice(0, LINKS_MAX);
  const alive = new Map<string, boolean>(); const undecided: string[] = [];
  const open = async (url: string) => {
    const res = await get(url, { headers: BROWSER_HEADERS, signal: AbortSignal.any([signal, AbortSignal.timeout(LINK_MS)]) });
    await res.body?.cancel();
    return res;
  };
  const onGithub = githubLookup(open, ls, signal);
  await Promise.all(Array.from({ length: LINKS_AT_ONCE }, async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      try {
        const res = await open(url);
        // 403、429 是网站挡机器，5xx 是一时的，都说明不了链接是假的。
        if (res.ok) alive.set(url, true);
        else if (res.status === 404 || res.status === 410) {
          const there = await onGithub(url);
          if (typeof there === 'string') undecided.push(`${url} ${there}`); else alive.set(url, there);
        }
        else undecided.push(`${url} HTTP ${res.status}`);
      } catch (error) {
        signal.throwIfAborted();
        // 走代理时不存在的域名也是 ECONNRESET，和断网分不开。
        undecided.push(`${url} ${String((error as Error).cause ?? error)}`);
      }
    }
  }));
  if (undecided.length) failed('delivery_links_undecided', new Error(undecided.join('\n')));
  return sources.filter((s) => s.urls.length).map((s) => ({ kind: 'links', target: s.target, ...judgeLinks(s.urls, alive) }));
}

/** 用主人存着的 GitHub 登录问一句仓库在不在。 */
export type LsRemote = (repo: string, signal: AbortSignal) => Promise<{ ok: boolean; stderr: string }>;
const lsRemote: LsRemote = (repo, signal) => new Promise((done) => {
  const env = { ...Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME'].map((key) => [key, process.env[key]])), LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0' };
  // 在根目录下跑：不吃 core 所在仓库自己的 git 配置。
  execFile('git', ['ls-remote', repo, 'HEAD'], { cwd: parse(process.execPath).root, windowsHide: true, env, signal, timeout: LINK_MS }, (error, _stdout, stderr) => done({ ok: !error, stderr: stderr.trim() || (error?.message ?? '') }));
});

/** 没登录看私有仓库也是 404：是 GitHub 仓库就再问一次。回 true 在、false 没有、字符串是判不了的原因。 */
function githubLookup(open: (url: string) => Promise<Response>, ls: LsRemote, signal: AbortSignal): (url: string) => Promise<boolean | string> {
  const repos = new Map<string, Promise<{ ok: boolean; stderr: string }>>(); const homes = new Map<string, Promise<Response>>();
  const once = <T>(seen: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> => {
    const asked = seen.get(key) ?? ask();
    seen.set(key, asked);
    return asked;
  };
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    const [owner = '', name = '', ...rest] = pathname.split('/').filter(Boolean);
    const repo = name.replace(/\.git$/, '');
    if (hostname !== 'github.com' || ![owner, repo].every((part) => /^[\w.][\w.-]*$/.test(part))) return false;
    const home = `https://github.com/${owner}/${repo}`; const key = home.toLowerCase();
    const { ok, stderr } = await once(repos, key, () => ls(home, signal));
    signal.throwIfAborted();
    if (!ok) return stderr.includes('Repository not found') ? false : `HTTP 404，git ls-remote：${stderr}`;
    if (!rest.length) return true;
    const page = await once(homes, key, () => open(home));
    if (page.ok) return false;
    return page.status === 404 ? '私有仓库，没登录看不到' : `仓库主页 HTTP ${page.status}`;
  };
}

function judgeLinks(urls: string[], alive: Map<string, boolean>): Result {
  const dead = urls.filter((u) => alive.get(u) === false);
  if (dead.length) return fail(`${dead.length} 个链接打不开：${dead.join('、')}`);
  const good = urls.filter((u) => alive.get(u)).length;
  const all = urls.length > 1 ? '都' : '';
  if (!good) return skipped(`${urls.length} 个链接${all}没法判断`);
  return pass(good === urls.length ? `${good} 个链接${all}打得开` : `${urls.length} 个链接，${good} 个打得开，${urls.length - good} 个没法判断`);
}

function isLocal(host: string): boolean {
  return !host.includes('.') || host.endsWith('.localhost') || /^(?:127|10|0|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\./.test(host);
}
const PLACEHOLDER = /(?:^|\.)example\.(?:com|org|net)$|\.(?:example|test|invalid|local)$/;
/** 去掉 # 后面的，方便全单去重；不该查的回 null。 */
function publicUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || isLocal(url.hostname) || PLACEHOLDER.test(url.hostname)) return null;
  url.hash = '';
  return url.href;
}
const unique = (raw: string[]) => [...new Set(raw.map(publicUrl).filter((u) => u !== null))];

export async function htmlLinks(html: string): Promise<string[]> {
  const { parseHTML } = await import('linkedom');
  return unique([...parseHTML(html).document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') as string));
}

export function textLinks(text: string): string[] {
  const prose = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm, '').replace(/(`+)[^`\n][^\n]*?\1/g, '')
    .replace(/\\([_*~()&])/g, '$1').replaceAll('&amp;', '&');
  const found: string[] = [];
  for (const m of prose.matchAll(/https?:\/\/[^\s<>"`|\\，。；：、！？（）【】「」『』《》“”‘’]+/g)) {
    const whole = balanced(m[0]);
    // 省略号、{id} 是写给人看的样子，不是真地址。
    if (/[{}…]|\.{3}/.test(whole)) continue;
    const inTarget = /[(<]$/.test(prose.slice(0, m.index));
    // 裸写的网址后面紧跟汉字，分不清哪里断开，不查。
    if (!inTarget && /\p{Script=Han}/u.test(whole)) continue;
    found.push(whole.replace(/[.,;:!?'*~\]]+$/, ''));
  }
  return unique(found);
}
// 停在第一个没配对的右括号：[字](网址) 的收尾，但维基那种 Foo_(bar) 要留着。
function balanced(url: string): string {
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') depth++;
    if (url[i] === ')' && --depth < 0) return url.slice(0, i);
  }
  return url;
}
