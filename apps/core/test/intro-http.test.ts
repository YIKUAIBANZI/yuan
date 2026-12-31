// 看板上的初识：GET 看有哪几路和读来的条目、开始读、认、划、改。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountIntro } from '../src/http/intro.ts';
import { present } from './helpers.ts';
import { aiSaid, claudeSession, rig, said, type Rig } from './intro-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const rigs: Rig[] = [];
const make = (opts: Parameters<typeof rig>[0] = {}) => { const r = rig(opts); rigs.push(r); return r; };
afterEach(() => { for (const r of rigs.splice(0)) r.cleanup(); });

const appOf = (r: Rig) => { const app = new Hono(); mountIntro(app, { intro: r.intro }); return app; };
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const put = (r: Rig, id: string, kind: string, text: string, refs = '[]') =>
  r.ledger.db.prepare("INSERT INTO intro_items(id,run_id,kind,text,refs,owner_said,status,created_at) VALUES(?,'run-1',?,?,?,1,'live',?)").run(id, kind, text, refs, new Date().toISOString());
const status = (r: Rig, id: string) => (r.ledger.db.prepare('SELECT status FROM intro_items WHERE id=?').get(id) as { status: string }).status;
const mem = (r: Rig, file: string) => readFileSync(join(r.dataDir, 'memory', file), 'utf8');
const get = async (app: Hono) => (await app.request('/api/intro')).json() as Promise<{ sources: { source: string; label: string; detail: string; connected?: boolean; server?: string }[]; items: { id: string }[]; groups: { kind: string; title: string }[]; run: unknown }>;

const GOOGLE_ROW = { id: 'google', entries: [{ id: 'gmail' }, { id: 'google-calendar' }] };

describe('GET /api/intro', () => {
  it('只列本机有的几路，中文标签和说明；邮箱没连时 connected=false', async () => {
    const r = make(); const app = appOf(r);
    claudeSession(r.home, '/work/app', 's1', [said('以后都先写测试'), aiSaid('好')]);
    mkdirSync(join(r.home, '.claude'), { recursive: true }); writeFileSync(join(r.home, '.claude', 'CLAUDE.md'), '中文回答');
    const body = await get(app);
    const month = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: 'numeric' }).format(new Date()); // 只数不读，按文件的时间算，不看里面写的。
    expect(body.sources).toEqual([
      { source: 'claude', label: 'Claude Code', detail: `1 段对话 · ${month} 月至今` },
      { source: 'rules', label: '规则文件', detail: '全局 1 份' },
      { source: 'mail', label: 'Gmail', detail: '未连接', connected: false, server: 'gmail' },
    ]);
    expect(body.groups.map((g) => g.title)).toEqual(['你是谁', '你在做的事', '你怎么要求干活', '你常来往的']);
    expect(body.run).toBeNull();
  });

  it('什么都没有：只剩邮箱一行；邮箱连上了 connected=true', async () => {
    const r = make({ mcp: () => ({ servers: () => [{ name: 'gmail', state: 'on', tools: [] }], directory: () => [GOOGLE_ROW] }) as never });
    const body = await get(appOf(r));
    expect(body.sources).toEqual([{ source: 'mail', label: 'Gmail', detail: '已连接', connected: true, server: 'google' }]);
  });

  it('邮箱没连：给看板的 server 是 gmail 所在那一行的 id（Google 几家合成一行）', async () => {
    const r = make({ mcp: () => ({ servers: () => [], directory: () => [{ id: 'notion', entries: [{ id: 'notion' }] }, GOOGLE_ROW] }) as never });
    const body = await get(appOf(r));
    expect(body.sources).toEqual([{ source: 'mail', label: 'Gmail', detail: '未连接', connected: false, server: 'google' }]);
  });

  it('带上还没认的条目', async () => {
    const r = make(); put(r, 'i1', 'who', '在读研');
    expect((await get(appOf(r))).items).toMatchObject([{ id: 'i1', kind: 'who', text: '在读研', refs: [] }]);
  });
});

describe('POST /api/intro/run', () => {
  it('读的时候再点回 409，坏请求体回 400', async () => {
    const r = make(); const app = appOf(r);
    claudeSession(r.home, '/work/app', 's1', [said('以后都先写测试'), aiSaid('好')]);
    const first = await app.request('/api/intro/run', json({ sources: ['claude'] }));
    expect(first.status).toBe(200);
    expect(await app.request('/api/intro/run', json({ sources: ['claude'] }))).toHaveProperty('status', 409);
    for (const bad of [{ sources: [] }, { sources: ['nope'] }, { sources: ['claude'], extra: 1 }, 'x']) {
      expect((await app.request('/api/intro/run', json(bad))).status).toBe(400);
    }
    expect((await app.request('/api/intro/run', { method: 'POST', body: 'not json' })).status).toBe(400);
    await r.waitFor(() => r.run().ticket_id !== null);
  });
});

describe('认、划、改', () => {
  it('confirm：写进档案，记一句已处理的主人的话，不起一轮', async () => {
    const r = make(); const app = appOf(r); put(r, 'i1', 'who', '在读研');
    expect((await app.request('/api/intro/items/i1/confirm', { method: 'POST' })).status).toBe(200);
    expect(status(r, 'i1')).toBe('confirmed');
    expect(mem(r, 'profile.md')).toContain('在读研');
    const rows = r.ledger.db.prepare('SELECT * FROM inbound').all() as { processed: number; body: string; source: string; schedule_name: string | null }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ processed: 1, schedule_name: 'intro:owner' });
    expect(present(rows[0]).body).toContain('在读研');
    expect(r.updated).toEqual([]);
    expect(r.events).toContainEqual({ type: 'intro.updated' });
    expect((await app.request('/api/intro/items/i1/confirm', { method: 'POST' })).status).toBe(404);
  });

  it('strike：划掉，再划一次 404，不写记忆', async () => {
    const r = make(); const app = appOf(r); put(r, 'i1', 'how', '错的');
    expect((await app.request('/api/intro/items/i1/strike', { method: 'POST' })).status).toBe(200);
    expect(status(r, 'i1')).toBe('struck');
    expect((await get(app)).items).toEqual([]);
    expect((await app.request('/api/intro/items/i1/strike', { method: 'POST' })).status).toBe(404);
    expect(mem(r, 'preferences.md')).not.toContain('错的');
    expect(r.ledger.db.prepare('SELECT COUNT(*) n FROM inbound').get()).toEqual({ n: 0 });
  });

  it('PUT：改后的字写进记忆；空字、多行、多余字段 400；没有这条 404', async () => {
    const r = make(); const app = appOf(r); put(r, 'i1', 'how', '先写代码');
    const put_ = (id: string, body: unknown) => app.request(`/api/intro/items/${id}`, { ...json(body), method: 'PUT' });
    for (const bad of [{ text: '' }, { text: '两\n行' }, { text: 'x', more: 1 }]) expect((await put_('i1', bad)).status).toBe(400);
    expect((await put_('nope', { text: '改' })).status).toBe(404);
    expect((await put_('i1', { text: '先写测试再写代码' })).status).toBe(200);
    expect(status(r, 'i1')).toBe('confirmed');
    expect(mem(r, 'preferences.md')).toContain('先写测试再写代码');
    expect(mem(r, 'preferences.md')).not.toContain('先写代码\n');
    expect(r.ledger.db.prepare('SELECT processed FROM inbound').all()).toEqual([{ processed: 1 }]);
  });
});
