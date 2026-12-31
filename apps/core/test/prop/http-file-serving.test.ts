import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, expect, it } from 'vitest';
import type { FilesResponse, FileView } from '@yuan/shared';
import { mountAgentPage } from '../../src/http/agent-page.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { testConfig } from '../helpers.ts';
import { forAll, type Draw } from './kit.ts';

const root = mkdtempSync(join(tmpdir(), 'yuan-prop-files-'));
const dataDir = join(root, 'data');
const config = testConfig(dataDir, 'http://127.0.0.1:9');
const ledger = new Ledger(dataDir);
const app = new Hono();
mountAgentPage(app, { dataDir, config, ledger, emit: () => {}, skills: () => [] });
afterAll(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });

let n = 0;
function addFile(path: string, data: string | Buffer) {
  const id = `f${++n}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  ledger.db.prepare("INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,NULL,?,?,?,'x')").run(id, path, path.split('/').at(-1), data.length);
  return id;
}

/** 浏览器照 CSP 判一个地址能不能取：有专门的指令看它，没有看 default-src。 */
function allows(csp: string, directive: string, url: string): boolean {
  const rules = new Map(csp.split(';').map((s) => s.trim().split(/\s+/)).map(([k, ...v]) => [k, v] as const));
  const sources = rules.get(directive) ?? rules.get('default-src') ?? ['*'];
  const scheme = url.slice(0, url.indexOf(':') + 1);
  return sources.some((s) => s === scheme || (s === '*' && /^https?:$/.test(scheme)) || (/^https?:/.test(s) && url.startsWith(s)));
}
// 浏览器打开地址时会执行脚本的那些类型；其余（纯文本、位图）不会。
const ACTIVE = /^(image\/svg\+xml|text\/html|text\/xml|application\/(xhtml\+xml|xml))/;

const DATA = { img: 'data:image/png;base64,iVBORw0KGgo=', style: 'data:text/css,a{}', font: 'data:font/woff2;base64,d09GMg==' };
const NET = ['http://x.example/a.png', 'https://x.example/a.js', 'http://127.0.0.1:7788/api/x'];
const EXT = ['.svg', '.SVG', '.Svg', '.sVg', '.html', '.HTM', '.xhtml', '.xml', '.png', '.PNG', '.jpg', '.JpEg', '.gif', '.webp', '.txt', '.md', '.js', '.mjs', '.css', '.json', '.pdf', '', '.svgz', '.svg.txt', '.txt.svg'];
const PARTS = ['<svg xmlns="http://www.w3.org/2000/svg">', '<script>fetch("/api/meta")</script>', `<image href="${NET[0]}"/>`, `<image href="${DATA.img}"/>`, '</svg>', '<!doctype html>', '中文', ' '];

it('任何能在打开时跑脚本的原文都带沙盒和 nosniff，且不放行任何网络来源', async () => {
  let active = 0;
  await forAll((d: Draw) => ({ ext: d.pick(EXT), body: d.text(PARTS, 6) }), async ({ ext, body }) => {
    const id = addFile(join(dataDir, 'raw', `file${n}${ext}`), body);
    const r = await app.request(`/api/files/${id}/raw`);
    expect(r.status).toBe(200);
    if (!ACTIVE.test(r.headers.get('content-type') ?? '')) return;
    active++;
    const csp = r.headers.get('content-security-policy') ?? '';
    const sandbox = csp.split(';').map((s) => s.trim()).find((s) => s === 'sandbox' || s.startsWith('sandbox '));
    expect(sandbox).toBeDefined();
    expect(sandbox).not.toContain('allow-same-origin');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    for (const url of NET) for (const dir of ['script-src', 'img-src', 'style-src', 'font-src', 'connect-src', 'media-src', 'frame-src', 'object-src']) expect(allows(csp, dir, url), `${dir} ${url}`).toBe(false);
  }, { runs: 200 });
  expect(active).toBeGreaterThan(20);
});

async function svgAllows(kinds: (keyof typeof DATA)[]) {
  const id = addFile(join(dataDir, 'raw', `data${n}.svg`), `<svg xmlns="http://www.w3.org/2000/svg">${kinds.map((k) => DATA[k]).join(' ')}</svg>`);
  const csp = (await app.request(`/api/files/${id}/raw`)).headers.get('content-security-policy') ?? '';
  for (const k of kinds) expect(allows(csp, `${k}-src`, DATA[k]), k).toBe(true);
}
it('只引用内嵌位图的矢量图，内嵌的位图放得出来', async () => {
  await forAll((d) => d.list(() => 'img' as const, 1, 5), svgAllows, { runs: 20 });
});
it('只引用内嵌资源的矢量图，内嵌的字体放得出来', async () => { await svgAllows(['font']); });

it('不管哪个任务有多少文件，产出库给出每个任务全部没归档的文件', async () => {
  const insert = ledger.db.prepare('INSERT INTO agent_files (id,ticket_id,path,name,size,created_at,archived_at) VALUES (?,?,?,?,1,?,?)');
  let big = 0;
  await forAll((d) => d.list((e) => ({ count: e.pick([0, 1, 7, 199, 200, 201, 650]), day: e.int(1, 9), archived: e.int(0, 3) }), 1, 4), async (tasks) => {
    ledger.db.exec('DELETE FROM agent_files');
    const want = new Set<string>();
    ledger.db.transaction(() => tasks.forEach((t, k) => {
      for (let i = 0; i < t.count; i++) {
        const gone = t.archived === 1 && i % 3 === 0;
        insert.run(`${k}-${i}`, `task-${k}`, `/tmp/${k}/${i}`, `${i}`, `2026-01-0${t.day}`, gone ? '2026-02-01' : null);
        if (!gone) want.add(`${k}-${i}`);
      }
    }))();
    const { files } = await (await app.request('/api/files')).json() as FilesResponse;
    expect(files.length).toBe(want.size);
    expect(files.every((f) => want.has(f.id))).toBe(true);
    if (want.size > 200) big++;
  }, { runs: 25 });
  expect(big).toBeGreaterThan(8);
});

// Windows 的文件名里不许有问号。
const NAMES = ['a', '中文', 'with space', 'q?x', 'h#1', '100%', '%41', 'a+b', "it's", 'x..y', 'é'].filter((n) => process.platform !== 'win32' || !n.includes('?'));
const KINDS = ['.css', '.js', '.png', '.svg', '.json', '.woff2', '.HTML'];
it('网页预览能取到文件夹里每个被引用的文件，取不到文件夹外和隐藏的任何文件', async () => {
  let fetched = 0; let escapes = 0;
  await forAll((d) => ({
    files: d.list((e) => ({ dirs: e.list((f) => f.pick(NAMES), 0, 2), name: e.pick(NAMES) + e.pick(KINDS), rooted: e.bool() }), 1, 5),
    attack: d.list((e) => e.pick(['..', '%2e%2e', '%2E%2E', '.', '%2f', '%252e%252e', 'out', 'outdir', '.hidden.json', 'secret.json', '']), 1, 5),
  }), async ({ files, attack }) => {
    const base = mkdtempSync(join(root, 'site-'));
    const dir = join(base, '网 页');
    writeFileSync(join(base, 'secret.json'), '机密');
    const refs = files.map((f, i) => {
      // 按序号分开，免得一个名字既当目录又当文件。
      const segs = [...f.dirs.map((x) => `d-${x}`), `${i}-${f.name}`];
      const path = join(dir, ...segs);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `内容${i}`);
      return { url: (f.rooted ? '/' : '') + segs.map(encodeURIComponent).join('/'), text: `内容${i}` };
    });
    writeFileSync(join(dir, '.hidden.json'), '机密');
    symlinkSync(join(base, 'secret.json'), join(dir, 'out.json'));
    symlinkSync(base, join(dir, 'outdir'));
    const id = addFile(join(dir, 'index.html'), `<!doctype html>${refs.map((r) => `<a href="${r.url}">x</a>`).join('')}`);
    const { page } = await (await app.request(`/api/files/${id}`)).json() as FileView;
    const at = new URL(page as string, 'http://yuan.localhost');
    const html = await (await app.request(at.pathname)).text();
    const links = [...html.matchAll(/<a href="([^"]*)">/g)].map((m) => m[1] as string);
    expect(links.length).toBe(refs.length);
    for (const [i, link] of links.entries()) {
      const r = await app.request(new URL(link, at).pathname);
      // 子目录里的网页会被塞进脚本，只看开头。
      expect([r.status, (await r.text()).includes((refs[i] as { text: string }).text)], refs[i]?.url).toEqual([200, true]);
      fetched++;
    }
    const prefix = at.pathname.replace(/[^/]*$/, '');
    for (const path of [attack.join('/'), `${attack.join('/')}/secret.json`, attack.join('%2f'), 'out.json', 'outdir/secret.json', '.hidden.json', '%2e%2e%2fsecret.json']) {
      const r = await app.request(prefix + path);
      escapes++;
      expect(await r.text(), path).not.toContain('机密');
    }
  }, { runs: 50 });
  expect(fetched).toBeGreaterThan(100);
  expect(escapes).toBeGreaterThan(300);
});
