// 元对「学到的」的两个工具，以及学到的、口味进上下文和任务书的样子。
import { expect, it } from 'vitest';
import { assemble, type ViewInput } from '../src/agent/view.ts';
import { learnedTools } from '../src/agent/tools/learned.ts';
import { learn } from '../src/dream/learned.ts';
import { assembleMemoryPrefix } from '../src/memory/inject.ts';
import { signal } from '../src/feedback/index.ts';
import { listTaste, proposeTaste } from '../src/taste/store.ts';
import { buildPack, renderBrief } from '../src/workers/brief.ts';
import { present } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';

function setup(turnId = 'turn-1') {
  const f = memoryFixture();
  const tools = learnedTools({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer, turnId, now: () => new Date() });
  const call = (name: string, args: object = {}) => present(tools.find(t => t.name === name)).execute('call', args) as Promise<{ content: { text: string }[]; details: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const turn = (id: string, status: string) => f.ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES (?,'web','chat',?,?)").run(id, status, new Date().toISOString());
  const row = (id: number) => f.ledger.db.prepare('SELECT settled_as,told_turn FROM learned WHERE id=?').get(id) as { settled_as: string | null; told_turn: string | null };
  return { f, call, hoursAgo, turn, row };
}

it('list_learned 给出没告诉过的全部，不满 20 小时的也给，并记在这一轮', async () => {
  const { f, call, hoursAgo, row } = setup();
  const old = learn(f.ledger, { kind: 'taste_active', artifact: 'taste:a', line: '旧的', action: 'undo', at: hoursAgo(30) });
  const fresh = learn(f.ledger, { kind: 'taste_back', artifact: 'taste:b', line: '新的', at: hoursAgo(1) });
  const r = await call('list_learned');
  expect(r.details.learned).toEqual([{ id: old, line: '旧的', action: 'undo' }, { id: fresh, line: '新的', action: null }]);
  expect([row(old).told_turn, row(fresh).told_turn]).toEqual(['turn-1', 'turn-1']);
});

it('这一轮说了话之后再调 list_learned，已经告诉过的不再给', async () => {
  const { f, call, turn } = setup();
  learn(f.ledger, { kind: 'taste_back', artifact: 'taste:b', line: '一条' });
  await call('list_learned'); turn('turn-1', 'replied');
  const r = await call('list_learned');
  expect(r.details.text).toBe('没有要说的');
});

it('undo_learned 认 12 和 L12 两种写法', async () => {
  const { f, call } = setup();
  const ids = ['a', 'b'].map(k => proposeTaste(f.ledger, { domain: 'work', rule: `规则${k}`, evidence: [{ episodeId: null, signalId: signal(f.ledger, { targetKind: 'reply', targetId: k, signal: 'correct' }), quote: 'q', at: '2026-11-01T00:00:00Z', eventId: null }] }));
  const rows = ids.map(id => learn(f.ledger, { kind: 'taste_active', artifact: `taste:${id}`, line: '学到', action: 'undo' }));
  expect((await call('undo_learned', { id: rows[0] })).details).toEqual({ ok: true, id: rows[0] });
  expect((await call('undo_learned', { id: `L${rows[1]}` })).details).toEqual({ ok: true, id: rows[1] });
});

it('撤一条口味生效的行，那条口味被收回', async () => {
  const { f, call } = setup();
  const id = proposeTaste(f.ledger, { domain: 'work', rule: '少用表格', evidence: [{ episodeId: null, signalId: signal(f.ledger, { targetKind: 'reply', targetId: 'x', signal: 'correct' }), quote: 'q', at: '2026-11-01T00:00:00Z', eventId: null }] });
  const row = learn(f.ledger, { kind: 'taste_active', artifact: `taste:${id}`, line: '学到', action: 'undo' });
  await call('undo_learned', { id: String(row) });
  expect(listTaste(f.ledger)[0]?.status).toBe('retired');
});

it('撤一条要批的行，回一句不行，行没变', async () => {
  const { f, call, row } = setup();
  const id = learn(f.ledger, { kind: 'skill_archive', artifact: 'skill:旧', line: '想归档', action: 'approve' });
  const r = await call('undo_learned', { id });
  expect(r.content[0]?.text).toContain('不能这么处理');
  expect(row(id).settled_as).toBeNull();
});

const input = (over: Partial<ViewInput> = {}): ViewInput => ({ stable: '我是元', memory: { index: '目录', profile: '', preferences: '', taste: '' },
  summary: null, events: [], pendingIds: [], tasks: [], scene: '现场：22:05', waits: null, now: Date.now(), ...over });

it('给了 learned，它在每轮变动的那段里，不在系统提示里', () => {
  const v = assemble(input({ learned: '<学到的>[L7] 少用表格（能撤）</学到的>' }));
  expect(v.turn).toContain('[L7] 少用表格');
  expect(v.system).not.toContain('[L7]');
  expect(assemble(input()).system).toBe(v.system);
});

it('memory.taste 有内容就出现在长期记忆那一层', () => {
  const v = assemble(input({ memory: { index: '目录', profile: '', preferences: '', taste: '- 少用表格' } }));
  expect(v.system).toContain('主人的长期记忆');
  expect(v.system).toContain('### 品味');
  expect(v.system).toContain('少用表格');
});

it('长期记忆超预算时先砍口味，其余几份还在', () => {
  const taste = Array.from({ length: 40 }, (_, i) => `- 口味${i}`).join('\n');
  const full = assembleMemoryPrefix({ index: '目录条目', profile: '档案条目', preferences: '偏好条目', taste }, 100000);
  const cut = assembleMemoryPrefix({ index: '目录条目', profile: '档案条目', preferences: '偏好条目', taste }, full.tokens - 20);
  expect(cut.truncated).toEqual(['taste']);
  expect(cut.text).toContain('目录条目'); expect(cut.text).toContain('偏好条目'); expect(cut.text).toContain('档案条目');
});

it('任务书：有口味就有「主人的口味」一段，没有就不出标题', () => {
  const pack = (taste: string) => buildPack({ ownerTexts: ['原话'], preferences: '', taste, repoNotes: '', sops: [] });
  const render = (taste: string) => renderBrief({ goal: '目标', mandate: '{}', acceptance: null, pack: pack(taste), cwd: '/w', branch: null });
  expect(render('- 少用表格')).toContain('主人的口味');
  expect(render('- 少用表格')).toContain('少用表格');
  expect(render('')).not.toContain('主人的口味');
});

it('告诉过、还能撤的，再调 list_learned 列在 told 里，好找回编号', async () => {
  const { f, call, turn } = setup();
  const id = learn(f.ledger, { kind: 'taste_active', artifact: 'taste:a', line: '学到一条口味', action: 'undo' });
  await call('list_learned'); turn('turn-1', 'replied');
  const r = await call('list_learned');
  expect(r.details).toEqual({ learned: [], told: [{ id, line: '学到一条口味', action: 'undo' }] });
});
