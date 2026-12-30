import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { assemble, RAW_HARD_CAP, type ContextTask, type ViewInput } from '../src/agent/view.ts';
import { estimateTokens } from '../src/memory/inject.ts';
import { yuanFixture } from './agent-helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { boardClient, jsonLines } from './helpers.ts';

const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
const base = (n: number, text: string, m: number) => ({ event_id: `evt-${n}`, device_id: 'mac', device_seq: n, thread_id: 'thr-main',
  parent_event_id: null, occurred_at: at(m), recorded_at: at(m), text });
const user = (n: number, text: string, m = n): ArchiveEvent => ({ ...base(n, text, m), type: 'user_message', actor: 'banz' });
const reply = (n: number, text: string, inbound: number[], m = n): ArchiveEvent => ({ ...base(n, text, m), type: 'assistant_message', actor: 'yuan',
  turn_id: `turn-${n}`, inbound_ids: inbound.map(i => `evt-${i}`) });
const fact = (n: number, text: string, m = n): ArchiveEvent => ({ ...base(n, text, m), type: 'task_event', actor: 'worker', ticket_id: 'tkt-a' });
const task = (over: Partial<ContextTask> = {}): ContextTask => ({ id: 'tkt-a', title: '改按钮', status: 'running', outcome: null,
  created_at: at(0), updated_at: at(0), has_live_assignment: 1, ...over });
const input = (over: Partial<ViewInput>): ViewInput => ({ stable: '我是元', memory: { index: '目录', profile: '', preferences: '', taste: '' },
  summary: null, events: [], pendingIds: [], tasks: [], scene: '现场：22:05', waits: null, now: Date.parse(at(0)), ...over });
const texts = (events: ArchiveEvent[]) => events.map(e => e.text);
const BACKGROUND = /^<元·本轮背景>\n[\s\S]*?\n<\/元·本轮背景>\n\n/;

it('多聊一问一答，系统提示一字不变，上一轮的历史是这一轮的前缀', () => {
  const one = [user(1, '问一')];
  const two = [...one, reply(2, '答一', [1]), user(3, '问二')];
  const three = [...two, reply(4, '答二', [3]), user(5, '问三')];
  const t1 = assemble(input({ events: one, pendingIds: ['evt-1'] }));
  const t2 = assemble(input({ events: two, pendingIds: ['evt-3'], scene: '现场：22:06' }));
  const t3 = assemble(input({ events: three, pendingIds: ['evt-5'], scene: '现场：22:07' }));
  expect(t2.system).toBe(t1.system); expect(t3.prefixHash).toBe(t1.prefixHash); expect(t1.prefixHash).toMatch(/^[0-9a-f]{16}$/);
  expect(texts(t2.history)).toEqual(['问一', '答一']);
  expect(t3.history.slice(0, t2.history.length)).toEqual(t2.history);
  expect(texts(t3.pending)).toEqual(['问三']);
});

it('31 分钟前、往回第 5 条的回复还在历史里', () => {
  const events = [user(1, '最早原话', 0), reply(2, '最早回复', [1], 0),
    ...[1, 2, 3, 4].flatMap(i => [user(i * 2 + 1, `原话${i}`, 20 + i), reply(i * 2 + 2, `回复${i}`, [i * 2 + 1], 20 + i)]), user(20, '新问题', 31)];
  const v = assemble(input({ events, pendingIds: ['evt-20'], now: Date.parse(at(31)) }));
  expect(texts(v.history.filter(e => e.type === 'assistant_message'))).toEqual(['最早回复', '回复1', '回复2', '回复3', '回复4']);
});

it('时间和任务状态变了，只有本轮背景跟着变，系统提示不动', () => {
  const a = assemble(input({ tasks: [task()], scene: '现场：22:05' }));
  const b = assemble(input({ tasks: [task({ status: 'ended', outcome: 'done', has_live_assignment: 0 })], scene: '现场：22:06' }));
  expect(b.system).toBe(a.system); expect(b.prefixHash).toBe(a.prefixHash);
  expect(a.system).not.toContain('改按钮'); expect(a.system).not.toContain('现场');
  expect(a.turn).toContain('"工人在跑":true'); expect(b.turn).toContain('改按钮：已完成'); expect(b.turn).toContain('现场：22:06');
});

const endedTask = (i: number, minutesAgo: number) => task({ id: `tkt-e${i}`, title: `旧事${i}`, status: 'ended', outcome: 'done', has_live_assignment: 0, updated_at: at(1000 - minutesAgo) });

it('任务行：没结束的全列，24 小时内结束的只列最近 5 张，其余折成一句', () => {
  const now = Date.parse(at(1000));
  const ended = [...Array.from({ length: 8 }, (_, i) => endedTask(i, 10 + i)), ...Array.from({ length: 22 }, (_, i) => endedTask(100 + i, 2000 + i))];
  const lines = assemble(input({ now, tasks: [task({ id: 'tkt-r1' }), ...ended, task({ id: 'tkt-r2' })] })).turn.split('\n');
  expect(lines.filter(l => l.includes('"工人在跑"')).length).toBe(2);
  expect(lines.filter(l => l.startsWith('旧事')).length).toBe(5);
  expect(lines.filter(l => l.startsWith('旧事')).map(l => l.split('：')[0])).toEqual(['旧事0', '旧事1', '旧事2', '旧事3', '旧事4']);
  expect(lines).toContain('另有 25 张更早结束的，用 list_tasks 查');
});

it('任务行：只有 3 张 24 小时内结束的，全列，没有「另有」', () => {
  const v = assemble(input({ now: Date.parse(at(1000)), tasks: [endedTask(1, 5), endedTask(2, 50), endedTask(3, 500)] }));
  expect(v.turn.split('\n').filter(l => l.startsWith('旧事')).length).toBe(3); expect(v.turn).not.toContain('另有');
});

const report = (claim: string) => JSON.stringify({ report_managed: true, ticket_id: 'tkt-a', status: 'completed', outcome: 'done', worker_claim: { text: claim, note: '工人自述，未核实' } });

it('工人报告：到的那轮和结束后都是结果摘要，结束后只在最后一条的位置，之后不再挪', () => {
  const t3events = [user(1, '改一下按钮'), reply(2, '派出去了', [1]), fact(3, report('改好了，跑了测试'))];
  const t3 = assemble(input({ events: t3events, pendingIds: ['evt-3'], tasks: [task()] }));
  expect(t3.pending[0]?.text).toContain('改好了，跑了测试'); expect(t3.pending[0]?.text).toContain('任务 tkt-a「改按钮」：进行中');
  const ended = [task({ status: 'ended', outcome: 'done', has_live_assignment: 0 })];
  const t4events = [...t3events, reply(4, '改好了', [3]), user(5, '谢谢')];
  const t4 = assemble(input({ events: t4events, pendingIds: ['evt-5'], tasks: ended }));
  expect(t4.history.map(e => e.text.split('\n')[0])).toEqual(['改一下按钮', '派出去了', '任务 tkt-a「改按钮」：已完成', '改好了']);
  expect(t4.history[2]?.text).toContain('工人说（未核实）：\n改好了，跑了测试');
  const t5 = assemble(input({ events: [...t4events, reply(6, '不客气', [5]), user(7, '下一件')], pendingIds: ['evt-7'], tasks: ended }));
  expect(t5.history.slice(0, t4.history.length)).toEqual(t4.history); expect(t5.prefixHash).toBe(t4.prefixHash);
});

it('原文超过上限：从最旧的裁，留一句提示，这一批来话一字不少', () => {
  const events = Array.from({ length: 100 }, (_, i) => [user(i * 2 + 1, '问'.repeat(500)), reply(i * 2 + 2, '答'.repeat(500), [i * 2 + 1])]).flat();
  const big = user(500, '新'.repeat(5000));
  const v = assemble(input({ events: [...events, big], pendingIds: ['evt-500'] }));
  expect(v.historyNote).toContain('recall');
  const raw = v.layers.find(l => l.id === 'L2r')?.tokens ?? Infinity;
  expect(raw).toBeLessThanOrEqual(RAW_HARD_CAP); expect(raw).toBeGreaterThan(RAW_HARD_CAP - 1000);
  expect(v.history.at(-1)?.event_id).toBe('evt-200');
  expect(v.pending).toEqual([big]); expect(v.layers.find(l => l.id === 'L4')?.tokens).toBe(5000);
  expect(assemble(input({ events: events.slice(0, 10), pendingIds: [] })).historyNote).toBeNull();
});

it('有摘要时只带摘要点之后的原文；摘要点找不到就全带', () => {
  const events = [user(1, '旧话'), reply(2, '旧答', [1]), user(3, '新话'), reply(4, '新答', [3]), user(5, '现在')];
  const v = assemble(input({ events, pendingIds: ['evt-5'], summary: { text: '之前聊了旧话', uptoEventId: 'evt-2' } }));
  expect(texts(v.history)).toEqual(['新话', '新答']);
  expect(v.system).toContain('之前聊了旧话'); expect(v.summary).toContain('<yuan_data kind="summary">');
  expect(v.layers.find(l => l.id === 'L2s')?.tokens).toBe(estimateTokens(v.summary));
  const lost = assemble(input({ events, pendingIds: ['evt-5'], summary: { text: '之前聊了旧话', uptoEventId: 'evt-x' } }));
  expect(texts(lost.history)).toEqual(['旧话', '旧答', '新话', '新答']);
});

it('按线索隔离时，别的线索的原话不进历史', async () => {
  const f = yuanFixture({ historyScope: 'thread' });
  f.fake.plan.push({ text: '甲答' }, { text: '乙答' });
  const say = async (text: string, thread: string) => { f.ledger.recordUser(f.writer.user(text, thread)); f.yuan.kick(); await f.yuan.settled(); };
  await say('甲线索的秘密', 'thr-a'); await say('乙线索的问题', 'thr-b');
  const second = JSON.stringify(f.body(1));
  expect(second).toContain('乙线索的问题'); expect(second).not.toContain('甲线索的秘密');
});

it('API 大脑：系统提示里没有现场和任务，本轮背景贴在第一条来话前，两条来话还是两条', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '一答' }, { text: '二答' });
  f.ledger.recordUser(f.writer.user('一问')); f.yuan.kick(); await f.yuan.settled();
  f.ledger.recordUser(f.writer.user('二问甲')); f.ledger.recordUser(f.writer.user('二问乙')); f.yuan.kick(); await f.yuan.settled();
  const [first, second] = [f.body(0).messages, f.body(1).messages] as { role: string; content: string }[][];
  const system = second?.find(m => m.role === 'system')?.content ?? '';
  expect(system).toBe(first?.find(m => m.role === 'system')?.content); expect(system).not.toContain('kind="scene"');
  const tail = second?.slice(-2).map(m => m.content) ?? [];
  expect(tail[0]).toMatch(BACKGROUND); expect(tail[0]).toContain('<yuan_data kind="scene">');
  expect(tail.map(t => t.replace(BACKGROUND, ''))).toEqual(['二问甲', '二问乙']);
  expect(second?.map(m => m.content.replace(BACKGROUND, ''))).toContain('一问');
});

it('看板能取到上一轮各层的大小，日志里也记了一行', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  expect(await (await client('/api/context/last')).json()).toBeNull();
  f.fake.plan.push({ text: '在' }); await f.say('在吗');
  const last = await (await client('/api/context/last')).json() as { turn_id: string; layers: { id: string; tokens: number }[]; prefix_hash: string; history_note: boolean };
  expect(last.layers.map(l => l.id)).toEqual(['L0', 'L1', 'L2s', 'L2r', 'L3', 'L4']);
  expect(last.layers.find(l => l.id === 'L4')?.tokens).toBe(2); expect(last.prefix_hash).toMatch(/^[0-9a-f]{16}$/); expect(last.history_note).toBe(false);
  const logged = readdirSync(join(f.dataDir, 'logs')).flatMap(name => jsonLines(join(f.dataDir, 'logs', name))).filter(l => l.type === 'context');
  expect(logged).toEqual([expect.objectContaining({ turn_id: last.turn_id, prefix_hash: last.prefix_hash, layers: last.layers })]);
  expect(logged[0]).toHaveProperty('real_input');
});

it('长期记忆 12000 token 一行不砍；超过 16000 就砍，L1 不超过 16000', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `行${i}${'记'.repeat(46)}`).join('\n');
  const small = assemble(input({ memory: { index: '目录', profile: lines(250), preferences: '', taste: '' } }));
  expect(small.memoryTruncated).toEqual([]);
  expect(small.layers.find(l => l.id === 'L1')?.tokens).toBeGreaterThan(11_800);
  expect(small.system).toContain('行249');
  const big = assemble(input({ memory: { index: '目录', profile: lines(500), preferences: '', taste: '' } }));
  expect(big.memoryTruncated.length).toBeGreaterThan(0);
  expect(big.layers.find(l => l.id === 'L1')?.tokens).toBeLessThanOrEqual(16_000);
});

it('原文 7 万不到硬顶：没有提示，一条不丢', () => {
  const events = Array.from({ length: 70 }, (_, i) => [user(i * 2 + 1, '问'.repeat(500)), reply(i * 2 + 2, '答'.repeat(500), [i * 2 + 1])]).flat();
  const v = assemble(input({ events, pendingIds: [] }));
  expect(v.historyNote).toBeNull(); expect(v.history).toHaveLength(140);
  expect(v.layers.find(l => l.id === 'L2r')?.tokens).toBeGreaterThanOrEqual(70_000);
  expect(v.layers.find(l => l.id === 'L2r')?.tokens).toBeLessThanOrEqual(RAW_HARD_CAP);
});

it('任务行：没仓库的票结束写「已交付，内容没核实」，带仓库的写「已完成」', () => {
  const now = Date.parse(at(10));
  const ended = { status: 'ended' as const, outcome: 'done' as const, has_live_assignment: 0, updated_at: at(5) };
  const turn = assemble(input({ now, tasks: [task({ ...ended, title: '纯文件', plain: 1 }), task({ ...ended, id: 'tkt-b', title: '改代码', plain: 0 })] })).turn;
  expect(turn).toContain('纯文件：已交付，内容没核实'); expect(turn).toContain('改代码：已完成');
});

it('给了浅记，它在本轮背景里排在等回话之后、现场之前；不给时背景照旧', () => {
  const v = assemble(input({ waits: '〔等回话〕', recents: '〔近期的事〕', scene: '现场：22:05' }));
  const [w, r, s] = ['〔等回话〕', '〔近期的事〕', '现场：22:05'].map((x) => v.turn.indexOf(x));
  expect(w).toBeGreaterThanOrEqual(0);
  expect(r).toBeGreaterThan(w as number);
  expect(s).toBeGreaterThan(r as number);
  expect(assemble(input({ waits: '〔等回话〕', scene: '现场：22:05' })).turn).toBe('〔等回话〕\n\n现场：22:05');
});
