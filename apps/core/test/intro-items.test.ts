// 初识读来的条目：进上下文、元在聊天里认划改、撤一次初识、忘掉。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { introTools } from '../src/agent/tools/intro.ts';
import { learn, settleLearned } from '../src/dream/learned.ts';
import { introBlock } from '../src/intro/store.ts';
import { assembleMemoryPrefix } from '../src/memory/inject.ts';
import { forgetFixture } from './forget-fixture.ts';
import { rig, type Rig } from './intro-fixture.ts';
import { present } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const rigs: Rig[] = [];
const make = () => { const r = rig(); rigs.push(r); return r; };
afterEach(() => { for (const r of rigs.splice(0)) r.cleanup(); });

const put = (r: Rig, id: string, kind: string, text: string, o: { run?: string; status?: string; refs?: string } = {}) =>
  r.ledger.db.prepare('INSERT INTO intro_items(id,run_id,kind,text,refs,owner_said,status,created_at) VALUES(?,?,?,?,?,1,?,?)')
    .run(id, o.run ?? 'run-1', kind, text, o.refs ?? '[]', o.status ?? 'live', new Date().toISOString());
const status = (r: Rig, id: string) => r.ledger.db.prepare('SELECT status,text FROM intro_items WHERE id=?').get(id) as { status: string; text: string };
const mem = (r: Rig, file: string) => readFileSync(join(r.dataDir, 'memory', file), 'utf8');
const ownerEvent = (r: Rig) => { const e = r.writer.user('他亲口说的', 'thr-main'); r.ledger.recordUser(e); return e.event_id; };
const call = async (r: Rig, chatIds: string[] | undefined, args: Record<string, unknown>) => {
  const tool = present(introTools(r.intro)({ chatIds } as never).find((t) => t.name === 'intro'));
  return (await tool.execute('t', args as never, undefined as never, undefined as never)).details as { text?: string; ok?: boolean; items?: { id: string; kind: string; text: string }[] };
};

describe('进上下文', () => {
  it('「读来的，主人没确认过」一段，超预算时先于口味让位', () => {
    const input = { index: '索引一行', profile: '档案一行', preferences: '偏好一行', taste: '口味一行', intro: ['- [a] 甲条读来的话', '- [b] 乙条读来的话'].join('\n') };
    const full = assembleMemoryPrefix(input, 10_000);
    expect(full.text).toContain('### 读来的，主人没确认过\n- [a] 甲条读来的话');
    expect(full.truncated).toEqual([]);
    const tight = assembleMemoryPrefix(input, full.tokens - 1);
    expect(tight.truncated).toEqual(['intro']);
    expect(tight.text).toContain('口味一行');
    expect(tight.text).toContain('- [a] 甲条');
    expect(tight.text).not.toContain('- [b] 乙条');
    const tighter = assembleMemoryPrefix({ ...input, intro: '- [a] 甲条读来的话' }, assembleMemoryPrefix({ ...input, intro: '' }, 10_000).tokens - 1);
    expect(tighter.truncated).toEqual(['intro', 'taste']);
  });

  it('只有还没认的条目带 id 进上下文，认了、划了的不在', () => {
    const r = make();
    put(r, 'i1', 'who', '在读研'); put(r, 'i2', 'how', '先说结论', { status: 'confirmed' }); put(r, 'i3', 'doing', '做元', { status: 'struck' });
    expect(introBlock(r.ledger)).toBe('- [i1] 在读研');
  });
});

describe('元在聊天里认、划、改', () => {
  it('confirm：who 写进档案「身份」，条目离开未认清单和上下文', async () => {
    const r = make(); const ev = ownerEvent(r);
    put(r, 'i1', 'who', '在读研，做人机交互');
    const out = await call(r, [ev], { op: 'confirm', id: 'i1' });
    expect(out.ok).toBe(true);
    expect(status(r, 'i1').status).toBe('confirmed');
    expect(mem(r, 'profile.md')).toMatch(/在读研，做人机交互/);
    expect(mem(r, 'profile.md')).toMatch(/confirmed/);
    expect(introBlock(r.ledger)).toBeNull();
    expect((await call(r, [ev], { op: 'list' })).items).toEqual([]);
  });

  it('doing 和 people 写进档案，how 写进偏好', async () => {
    const r = make(); const ev = ownerEvent(r);
    put(r, 'd', 'doing', '在做元'); put(r, 'p', 'people', '常和小王对接'); put(r, 'h', 'how', '结论先行');
    for (const id of ['d', 'p', 'h']) await call(r, [ev], { op: 'confirm', id });
    const profile = mem(r, 'profile.md'); const prefs = mem(r, 'preferences.md');
    expect(profile).toContain('在做元'); expect(profile).toContain('常和小王对接'); expect(profile).not.toContain('结论先行');
    expect(prefs).toContain('结论先行'); expect(prefs).toMatch(/confirmed/);
  });

  it('fix：写进去的是改后的字', async () => {
    const r = make(); const ev = ownerEvent(r);
    put(r, 'i1', 'who', '在读本科');
    expect((await call(r, [ev], { op: 'fix', id: 'i1', text: '在读研究生' })).ok).toBe(true);
    expect(status(r, 'i1')).toEqual({ status: 'confirmed', text: '在读研究生' });
    expect(mem(r, 'profile.md')).toContain('在读研究生');
    expect(mem(r, 'profile.md')).not.toContain('在读本科');
  });

  it('strike：划掉，不写记忆；已处理或不存在的条目给出说明', async () => {
    const r = make(); const ev = ownerEvent(r);
    put(r, 'i1', 'who', '错的');
    expect((await call(r, [ev], { op: 'strike', id: 'i1' })).ok).toBe(true);
    expect(status(r, 'i1').status).toBe('struck');
    expect(mem(r, 'profile.md')).not.toContain('错的');
    expect((await call(r, [ev], { op: 'strike', id: 'i1' })).text).toBe('没有还没认的这条：i1');
    expect((await call(r, [ev], { op: 'confirm', id: 'nope' })).text).toBe('没有还没认的这条：nope');
  });

  it('这一轮没有主人的话：认、划、改、再读都被拒，只能 list', async () => {
    const r = make();
    put(r, 'i1', 'who', '在读研');
    const refuse = '这一轮没有主人的话，先问他，等他回了再动。';
    for (const args of [{ op: 'confirm', id: 'i1' }, { op: 'strike', id: 'i1' }, { op: 'fix', id: 'i1', text: '改' }, { op: 'start' }]) {
      expect((await call(r, undefined, args)).text).toBe(refuse);
      expect((await call(r, [], args)).text).toBe(refuse);
    }
    expect(status(r, 'i1').status).toBe('live');
    expect(r.ledger.db.prepare('SELECT COUNT(*) n FROM intro_runs').get()).toEqual({ n: 0 });
    expect((await call(r, undefined, { op: 'list' })).items).toEqual([{ id: 'i1', kind: 'who', text: '在读研' }]);
  });
});

describe('撤一次初识', () => {
  it('撤掉这次读出来、还没认的；认过的不动，别的一次的不动', () => {
    const r = make();
    put(r, 'a', 'who', '甲', { run: 'run-1' }); put(r, 'b', 'how', '乙', { run: 'run-1', status: 'confirmed' });
    put(r, 'c', 'doing', '丙', { run: 'run-2' });
    const id = learn(r.ledger, { kind: 'intro_read', artifact: 'intro:run-1', line: '初识读了几条', action: 'undo' });
    const res = settleLearned({ ledger: r.ledger, dataDir: r.dataDir, writer: r.writer }, id, 'undo');
    expect(res).toEqual({ ok: true });
    expect(status(r, 'a').status).toBe('struck');
    expect(status(r, 'b').status).toBe('confirmed');
    expect(status(r, 'c').status).toBe('live');
  });
});

describe('忘掉', () => {
  it('条目的字或出处原话里有要忘的词，整行删；别的条目还在', async () => {
    const f = forgetFixture();
    const ins = (id: string, text: string, refs: string) => f.ledger.db.prepare("INSERT INTO intro_items(id,run_id,kind,text,refs,owner_said,status,created_at) VALUES(?, 'r','who',?,?,1,'live','2026-12-01T00:00:00Z')").run(id, text, refs);
    ins('t', '做过外贸', '[]');
    ins('q', '在读研', JSON.stringify([{ id: 'c1', quote: '他说：我做外贸出身' }]));
    ins('k', '每周跑步', '[]');
    const { proposal } = await f.propose(['外贸']);
    f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
    expect(f.ledger.db.prepare('SELECT id FROM intro_items').all()).toEqual([{ id: 'k' }]);
  });
});
