import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { FilesResponse, FileView, ProfileResponse, TextConflictResponse, TextFileResponse } from '@yuan/shared';
import { mountAgentPage } from '../src/http/agent-page.ts';
import { Ledger } from '../src/ledger/db.ts';
import { testConfig } from './helpers.ts';

const ledgers: Ledger[] = [];
afterEach(() => { for (const l of ledgers.splice(0)) l.close(); });

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-agentpage-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  ledgers.push(ledger);
  mkdirSync(join(dataDir, 'soul'), { recursive: true });
  const revealed: string[] = [];
  const app = new Hono();
  mountAgentPage(app, { dataDir, config, ledger, emit: () => {}, skills: () => [{ name: 'x', description: '做 x' }], reveal: (p) => revealed.push(p) });
  const addFile = (id: string, name: string, data: string | Buffer) => {
    const path = join(dataDir, name);
    writeFileSync(path, data);
    ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,NULL,?,?,?,?)').run(id, path, name, data.length, 'x');
    return path;
  };
  const put = (name: string, body: unknown) => app.request(`/api/texts/${name}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { dataDir, app, revealed, addFile, put, db: ledger.db };
}

it('profile：名字、手、技能、三行模型', async () => {
  const { app } = setup();
  const p = (await (await app.request('/api/profile')).json()) as ProfileResponse;
  expect(p.name).toBeTruthy();
  expect(p.skills).toEqual([{ name: 'x', description: '做 x' }]);
  expect(p.models.map((m) => m.role)).toEqual(['router', 'fallback', 'consolidate']);
  expect(p.hands.write.length).toBeGreaterThan(0);
  expect(JSON.stringify(p.hands)).not.toContain(process.env['HOME'] + '/');
});

it('文本：读、写、旧 mtime 409、force 覆盖；非法名 404', async () => {
  const { app, put, dataDir } = setup();
  writeFileSync(join(dataDir, 'soul/SOUL.md'), '你好');
  const first = (await (await app.request('/api/texts/SOUL.md')).json()) as TextFileResponse;
  expect(first.content).toBe('你好');
  const saved = (await (await put('SOUL.md', { content: '新的', base_mtime_ms: first.mtime_ms })).json()) as TextFileResponse;
  expect(saved.content).toBe('新的');
  const stale = await put('SOUL.md', { content: '别处的', base_mtime_ms: first.mtime_ms - 1000 });
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as TextConflictResponse).disk.content).toBe('新的');
  const forced = await put('SOUL.md', { content: '用我的', base_mtime_ms: 1, force: true });
  expect(((await forced.json()) as TextFileResponse).content).toBe('用我的');
  expect((await app.request('/api/texts/passwd')).status).toBe(404);
  expect((await put('passwd', { content: 'x', base_mtime_ms: 0 })).status).toBe(404);
});

it('文件：元信息带 exists；大文本只给前 200KB；图片原样；reveal 204', async () => {
  const { app, addFile, revealed } = setup();
  addFile('f1', 'a.md', '短');
  const big = addFile('f2', 'big.txt', 'a'.repeat(1024 * 1024 + 5));
  addFile('f3', 'p.png', Buffer.from([137, 80, 78, 71]));
  const v = (await (await app.request('/api/files/f1')).json()) as FileView;
  expect(v).toMatchObject({ name: 'a.md', exists: true });
  const r = await app.request('/api/files/f2/raw');
  expect(r.headers.get('x-truncated')).toBe('1');
  expect((await r.text()).length).toBe(200 * 1024);
  const small = await app.request('/api/files/f1/raw');
  expect(small.headers.get('x-truncated')).toBeNull();
  expect(await small.text()).toBe('短');
  const img = await app.request('/api/files/f3/raw');
  expect(img.headers.get('content-type')).toBe('image/png');
  expect((await app.request('/api/files/f2/reveal', { method: 'POST' })).status).toBe(204);
  expect(revealed).toEqual([big]);
  expect((await app.request('/api/files/nope')).status).toBe(404);
});

it('文件：html 超过 1MB 也整份给，同样大的非 html 仍截断', async () => {
  const { app, addFile } = setup();
  const size = 1024 * 1024 + 5;
  addFile('w1', 'page.html', '<p>'.padEnd(size, 'a'));
  addFile('w2', 'page.htm', '<p>'.padEnd(size, 'a'));
  addFile('w3', 'page.txt', '<p>'.padEnd(size, 'a'));
  for (const id of ['w1', 'w2']) {
    const r = await app.request(`/api/files/${id}/raw`);
    expect(r.headers.get('x-truncated')).toBeNull();
    expect((await r.text()).length).toBe(size);
  }
  const cut = await app.request('/api/files/w3/raw');
  expect(cut.headers.get('x-truncated')).toBe('1');
  expect((await cut.text()).length).toBe(200 * 1024);
});

it('文件：PDF 和视频认后缀不分大小写，超过 1MB 也整份给，Range 只回那一段', async () => {
  const { app, addFile } = setup();
  // 内容里没有 NUL：认成 PDF、视频靠的只是后缀。
  const data = '0123456789'.padEnd(1024 * 1024 + 5, 'a');
  for (const [name, type] of [['a.pdf', 'application/pdf'], ['B.PDF', 'application/pdf'], ['c.mp4', 'video/mp4'], ['d.M4V', 'video/mp4'], ['e.mov', 'video/quicktime'], ['f.WebM', 'video/webm']] as const) {
    addFile(name, name, data);
    const whole = await app.request(`/api/files/${name}/raw`);
    expect([whole.status, whole.headers.get('content-type'), whole.headers.get('x-content-type-options'), whole.headers.get('x-truncated')], name).toEqual([200, type, 'nosniff', null]);
    expect(await whole.text() === data, name).toBe(true);
    const part = await app.request(`/api/files/${name}/raw`, { headers: { Range: 'bytes=2-5' } });
    expect([part.status, part.headers.get('content-type'), part.headers.get('content-range'), await part.text()], name).toEqual([206, type, `bytes 2-5/${data.length}`, '2345']);
  }
});

it('文件：超过 1MB 的 docx 这类二进制整份给，一个字节不差', async () => {
  const { app, addFile } = setup();
  const data = Buffer.concat([Buffer.from('PK\x03\x04\x14\x00'), randomBytes(1024 * 1024 + 5)]);
  addFile('d1', 'a.docx', data);
  const r = await app.request('/api/files/d1/raw');
  expect([r.status, r.headers.get('content-type'), r.headers.get('x-truncated')]).toEqual([200, 'application/octet-stream', null]);
  expect(Buffer.from(await r.arrayBuffer()).equals(data)).toBe(true);
});

it('产出库：新的在前；带任务的给任务标题，没任务的是 null', async () => {
  const { app, addFile, db } = setup();
  db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('t1','整理调研','g','ended','{}','x','x')").run();
  addFile('old', 'old.md', 'a');
  addFile('mid', 'mid.md', 'b');
  addFile('new', 'new.md', 'c');
  db.prepare("UPDATE agent_files SET created_at='2026-01-01T00:00:00Z' WHERE id='old'").run();
  db.prepare("UPDATE agent_files SET created_at='2026-01-02T00:00:00Z', ticket_id='t1' WHERE id='mid'").run();
  db.prepare("UPDATE agent_files SET created_at='2026-01-03T00:00:00Z' WHERE id='new'").run();
  const { files } = (await (await app.request('/api/files')).json()) as FilesResponse;
  expect(files.map((f) => [f.id, f.task])).toEqual([['new', null], ['mid', '整理调研'], ['old', null]]);
});

it('文件：svg 原文带沙盒 CSP 和 nosniff，内容和类型不变；png 不要求', async () => {
  const { app, addFile } = setup();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  addFile('s1', 'x.svg', svg);
  const r = await app.request('/api/files/s1/raw');
  expect(r.headers.get('content-type')).toBe('image/svg+xml');
  expect(await r.text()).toBe(svg);
  expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; sandbox");
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
});

it('文件列表：大任务的源码不能挤掉较早任务；每个任务的文件保留完整', async () => {
  const { app, db } = setup();
  const insert = db.prepare('INSERT INTO agent_files (id,ticket_id,path,name,size,created_at) VALUES (?,?,?,?,1,?)');
  insert.run('older', 'old-task', '/tmp/report.md', 'report.md', '2026-01-01');
  for (let n = 0; n < 205; n++) insert.run(`source-${n}`, 'new-task', `/tmp/${n}.ts`, `${n}.ts`, '2026-01-02');
  const { files } = await (await app.request('/api/files')).json() as FilesResponse;
  expect(files).toHaveLength(206);
  expect(files.at(-1)).toMatchObject({ id: 'older', ticket_id: 'old-task' });
});

it('任务文件夹：有就在访达里打开，没有就 404 且不打开', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-agentpage-')); const ledger = new Ledger(dataDir); ledgers.push(ledger);
  const opened: string[] = []; const app = new Hono();
  mountAgentPage(app, { dataDir, config: testConfig(dataDir, 'http://127.0.0.1:9'), ledger, emit: () => {}, skills: () => [], openDir: (p) => opened.push(p) });
  const at = new Date().toISOString();
  for (const id of ['t-ok', 't-gone']) ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES(?,?,?,'ended','{}',?,?)").run(id, id, id, at, at);
  const folder = join(dataDir, 'work'); mkdirSync(folder);
  for (const [id, cwd] of [['t-ok', folder], ['t-gone', join(dataDir, '没了')]] as const) {
    ledger.db.prepare("INSERT INTO sessions(id,worker,node_id,cwd,created_at) VALUES(?,'fake','mac',?,?)").run(`s-${id}`, cwd, at);
    ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status,started_at) VALUES(?,?,?,'fake','mac','completed',?)").run(`a-${id}`, id, `s-${id}`, at);
  }
  expect((await app.request('/api/tasks/t-ok/folder', { method: 'POST' })).status).toBe(204);
  expect(opened).toEqual([folder]);
  const res = await app.request('/api/tasks/t-gone/folder', { method: 'POST' });
  expect(res.status).toBe(404); expect(await res.json()).toEqual({ error: '文件夹不在了' });
  expect((await app.request('/api/tasks/none/folder', { method: 'POST' })).status).toBe(404);
  expect(opened).toEqual([folder]);
});

it('网页：给一个带签名的地址，旁边的文件跟着能取；出了文件夹、隐藏的、不是网页用的一律没有', async () => {
  const { app, addFile, dataDir } = setup();
  addFile('site', 'index.html', '<!doctype html><link href="/a b.css"><a href="//x.com">x</a>');
  writeFileSync(join(dataDir, 'a b.css'), 'h1{}');
  writeFileSync(join(dataDir, '.env.json'), '{}');
  writeFileSync(join(dataDir, 'notes.md'), '私事');
  const outside = join(mkdtempSync(join(tmpdir(), 'yuan-outside-')), 'x.json');
  writeFileSync(outside, '{}');
  symlinkSync(outside, join(dataDir, 'link.json'));
  const { page } = (await (await app.request('/api/files/site')).json()) as FileView;
  const html = await app.request(page ?? '');
  expect(html.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
  const root = (page ?? '').replace(/[^/]*$/, '');
  const body = await html.text();
  expect(body).toMatch(/^<!doctype html>/);
  expect(body).toContain(`href="${root}a b.css"`);
  expect(body).toContain('href="//x.com"');
  const css = await app.request(`${root}a%20b.css`);
  expect(css.headers.get('content-type')).toContain('text/css');
  expect(css.headers.get('access-control-allow-origin')).toBe('*');
  const part = await app.request(`${root}a%20b.css`, { headers: { Range: 'bytes=0-1' } });
  expect([part.status, await part.text()]).toEqual([206, 'h1']);
  for (const bad of ['.env.json', 'notes.md', 'link.json', '%2e%2e%2fx.json', '没有.css']) expect((await app.request(root + bad)).status, bad).toBe(404);
  expect((await app.request(`/pages/site/${'0'.repeat(64)}/index.html`)).status).toBe(404);
  addFile('plain', 'x.txt', 'x');
  expect(((await (await app.request('/api/files/plain')).json()) as FileView).page).toBeUndefined();
});
