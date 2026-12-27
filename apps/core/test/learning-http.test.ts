// 看板上的口味清单、「学到的」清单和撤回：Banz 点一下就能否决或撤掉。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { mountLearned } from '../src/dream/http.ts';
import { learn } from '../src/dream/learned.ts';
import { signal } from '../src/feedback/index.ts';
import { mountTaste } from '../src/taste/http.ts';
import { listTaste, proposeTaste } from '../src/taste/store.ts';
import { boardClient } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';

function setup() {
  const f = memoryFixture();
  const app = new Hono(); mountTaste(app, f); mountLearned(app, f);
  const get = async (path: string) => (await app.request(path)).json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const post = (path: string) => app.request(path, { method: 'POST' });
  const taste = (rule: string, at = '2026-11-20T08:00:00.000Z') => proposeTaste(f.ledger, { domain: 'communication', rule,
    evidence: [{ episodeId: null, signalId: signal(f.ledger, { targetKind: 'reply', targetId: `r-${rule}`, signal: 'correct', at }), quote: `主人说过：${rule}`, at, eventId: 'evt-1' }] });
  return { f, app, get, post, taste };
}

it('口味清单列出没被否决的口味，带证据', async () => {
  const { get, taste } = setup();
  const id = taste('少用表格');
  const { rules } = await get('/api/taste');
  expect(rules).toHaveLength(1);
  expect(rules[0]).toMatchObject({ id, rule: '少用表格', status: 'candidate', evidence: [{ quote: '主人说过：少用表格', event_id: 'evt-1' }] });
});

it('否决一条口味后，清单里没了；再否决或 id 不存在都是 404', async () => {
  const { get, post, taste } = setup();
  const id = taste('少用表格'); const keep = taste('先说结论');
  expect((await post(`/api/taste/${id}/veto`)).status).toBe(200);
  expect((await get('/api/taste')).rules.map((r: { id: string }) => r.id)).toEqual([keep]);
  expect((await post(`/api/taste/${id}/veto`)).status).toBe(404);
  expect((await post('/api/taste/不存在/veto')).status).toBe(404);
});

it('学到的清单：没了结的排前面，了结了的不再给动作', async () => {
  const { f, get, post } = setup();
  const old = learn(f.ledger, { kind: 'taste_active', artifact: 'taste:x', line: '先学的', action: 'undo', at: new Date(Date.now() - 3_600_000).toISOString() });
  const fresh = learn(f.ledger, { kind: 'taste_back', artifact: 'taste:y', line: '后学的', at: new Date(Date.now() - 1_000).toISOString() });
  f.ledger.db.prepare("UPDATE learned SET settled_at=?, settled_as='undo' WHERE id=?").run(new Date().toISOString(), fresh);
  const { items } = await get('/api/learned');
  expect(items.map((i: { id: number; action: string | null }) => [i.id, i.action])).toEqual([[old, 'undo'], [fresh, null]]);
  void post;
});

it('撤「口味生效」那一行：口味被否决，那一行了结；重复撤 409', async () => {
  const { f, get, post, taste } = setup();
  const id = taste('少用表格');
  // 生效后才有 taste_active 那一行。
  f.ledger.db.prepare('UPDATE taste_rules SET evidence=? WHERE id=?').run(JSON.stringify(
    [1, 2, 3].map(i => ({ episodeId: `ep-${i}`, signalId: i, quote: `q${i}`, at: `2026-11-0${i}T00:00:00.000Z`, eventId: null }))), id);
  const row = learn(f.ledger, { kind: 'taste_active', artifact: `taste:${id}`, line: '学到一条口味：少用表格', action: 'undo' });
  expect((await post(`/api/learned/${row}/undo`)).status).toBe(200);
  expect(listTaste(f.ledger)[0]?.status).toBe('retired');
  expect((await get('/api/taste')).rules).toEqual([]);
  expect((await post(`/api/learned/${row}/undo`)).status).toBe(409);
});

it('撤不存在的一行是 404，不认识的动作也是 404', async () => {
  const { f, post } = setup();
  const row = learn(f.ledger, { kind: 'taste_active', artifact: 'taste:x', line: '一条', action: 'undo' });
  expect((await post('/api/learned/9999/undo')).status).toBe(404);
  expect((await post(`/api/learned/${row}/删掉`)).status).toBe(404);
});

// 一次真的整理提交，加上整理时记下的「学到的」一行。
function consolidated(f: ReturnType<typeof memoryFixture>) {
  f.writer.ensureMemoryRepo();
  const before = f.writer.readMemory('preferences.md');
  const u = f.writer.user('默认中文');
  const run = { id: `run-${u.event_id}`, device_id: 'mac', day: '2026-11-20', variant: 'purpose' as const, model: 'm', from_seq: 1, to_seq: 1, event_ids: [u.event_id], started_at: '2026-11-20T00:00:00Z', finished_at: '2026-11-20T00:01:00Z' };
  const { commit } = f.writer.applyMemoryBatch([{ file: 'preferences.md', baseHash: before.hash, ops: [{ type: 'add', section: '偏好', status: 'stated', text: '默认中文', src: [u.event_id], at: '2026-11-20' }] }], { by: 'yuan', message: 'consolidate: purpose 2026-11-20', srcEventIds: [u.event_id], run });
  f.ledger.db.prepare("INSERT INTO consolidation_runs(id,device_id,day,variant,model,status,from_seq,to_seq,commit_sha,event_ids,started_at,finished_at) VALUES(?,?,?,?,?,'ok',1,1,?,?,?,?)")
    .run(run.id, 'mac', run.day, 'purpose', 'm', commit, JSON.stringify(run.event_ids), run.started_at, run.finished_at);
  const row = learn(f.ledger, { kind: 'memory_consolidated', artifact: `memory:${commit}`, line: '整理了记忆：新记 1 条', action: 'undo' });
  return { before, row };
}

it('记忆状态给出最近一次整理能撤的那一行；撤了之后记忆回到整理前，状态里没有可撤的了', async () => {
  const { f, post } = setup();
  const client = await boardClient(f.dataDir, 8765, f.send);
  const { before, row } = consolidated(f);
  const status = async () => (await (await client('/api/memory/status')).json()) as { undo: number | null };
  expect((await status()).undo).toBe(row);
  expect((await post(`/api/learned/${row}/undo`)).status).toBe(200);
  expect(f.writer.readMemory('preferences.md').text).toBe(before.text);
  expect((await status()).undo).toBeNull();
});

it('整理之后同一处又被手改过：撤回 409，并说明原因，手改的内容还在', async () => {
  const { f, post } = setup();
  const { row } = consolidated(f);
  const file = join(f.dataDir, 'memory/preferences.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('默认中文', '默认繁体中文'));
  f.writer.commitHumanEdits();
  const res = await post(`/api/learned/${row}/undo`);
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain('撤不了');
  expect(readFileSync(file, 'utf8')).toContain('默认繁体中文');
});
