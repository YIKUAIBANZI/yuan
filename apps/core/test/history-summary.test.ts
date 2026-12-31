import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { contextText, rawHistory } from '../src/agent/view.ts';
import { estimateTokens } from '../src/memory/inject.ts';
import { FOLD_MAX, HISTORY_BUDGET, KEEP_RAW, SUMMARY_CAP, compact, planCompaction, readSummary, saveSummary } from '../src/memory/summary.ts';
import type { YuanOptions } from '../src/agent/yuan.ts';
import { createGate } from './fakes/fake-llm.ts';
import { yuanFixture } from './agent-helpers.ts';
import { forgetFixture } from './forget-fixture.ts';
import { waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;

// 一对约 1005 token：主人一千字，元一句短答。记号带括号，免得 p1 撞上 p10。
const mark = (tag: string, i: number) => `〔${tag}${i}〕`;
const FILLER = '甲'.repeat(1000);
type Fixture = ReturnType<typeof yuanFixture>;
function seed(f: Pick<Fixture, 'writer'>, pairs: number, tag = 'p'): void {
  for (let i = 0; i < pairs; i++) {
    const u = f.writer.user(`${mark(tag, i)}${FILLER}`);
    f.writer.assistant(`好${mark(tag, i)}`, `turn-seed-${tag}-${i}`, [u.event_id]);
  }
}
const tokens = (events: ArchiveEvent[]) => events.reduce((n, e) => n + estimateTokens(contextText(e)), 0);
const raw = (f: Fixture) => rawHistory({ events: f.archive(), summary: readSummary(f.ledger.db, 'all'), tasks: [], pendingIds: [] });
const logged = (dataDir: string, type: string) => existsSync(join(dataDir, 'logs'))
  && readdirSync(join(dataDir, 'logs')).some(name => readFileSync(join(dataDir, 'logs', name), 'utf8').split('\n').some(l => l.includes(`"type":"${type}"`)));
const section = (prompt: string, name: string) => prompt.split(`【${name}】\n`)[1]?.split('\n\n【')[0] ?? '';
function stubModel() {
  const calls: { system: string; prompt: string }[] = [];
  const model: NonNullable<YuanOptions['compactModel']> = async (system, prompt) => { calls.push({ system, prompt }); return `摘要${calls.length}`; };
  return { calls, model };
}
async function turn(f: Fixture, text = '在吗'): Promise<void> {
  f.fake.plan.push({ text: '在' }); f.say(text); await f.yuan.settled();
}

it('历史 2.9 万不压；3.1 万压，留下 ≥1 万整条原文，边界是元的回复', async () => {
  const under = stubModel(); const a = yuanFixture({ compactModel: under.model });
  seed(a, 29); await turn(a);
  expect(under.calls).toHaveLength(0); expect(readSummary(a.ledger.db, 'all')).toBeNull();

  const over = stubModel(); const b = yuanFixture({ compactModel: over.model });
  seed(b, 31); await turn(b);
  expect(over.calls).toHaveLength(1);
  const row = readSummary(b.ledger.db, 'all');
  expect(row).toMatchObject({ text: '摘要1', tokens: estimateTokens('摘要1') });
  expect(b.archive().find(e => e.event_id === row?.uptoEventId)?.type).toBe('assistant_message');
  const left = raw(b);
  expect(tokens(left)).toBeGreaterThanOrEqual(KEEP_RAW);
  // 一对约 1005，凑够 1 万要留 10 对：p21 到 p30，再加这一轮。
  expect(left[0]?.text).toBe(`${mark('p', 21)}${FILLER}`);
  expect(over.calls[0]?.prompt).toContain(`${mark('p', 20)}${FILLER}`);
  expect(b.ledger.db.prepare('SELECT runs FROM history_summaries').get()).toEqual({ runs: 1 });
});

it('只把要折的那段和旧摘要发给模型；时间写到分钟，标明谁说的', async () => {
  const s = stubModel(); const f = yuanFixture({ compactModel: s.model });
  seed(f, 31); await turn(f, '第一轮');
  const first = s.calls[0]?.prompt ?? '';
  expect(s.calls[0]?.system).toContain('上下文压缩');
  expect(section(first, '已有摘要')).toBe('（无）');
  expect(first).toContain(mark('p', 0)); expect(first).not.toContain(mark('p', 21)); expect(first).not.toContain('第一轮');
  expect(first).toMatch(/\n\d{4}-\d{2}-\d{2} \d{2}:\d{2} \| 主人 \| 〔p0〕/);
  expect(first).toMatch(/\n\d{4}-\d{2}-\d{2} \d{2}:\d{2} \| 元 \| 好〔p0〕/);

  seed(f, 30, 'q'); await turn(f, '第二轮');
  const second = s.calls[1]?.prompt ?? '';
  expect(section(second, '已有摘要')).toBe('摘要1');
  expect(second).not.toContain(mark('p', 0)); expect(second).not.toContain(mark('p', 20));
  expect(second).toContain(mark('p', 21)); expect(second).toContain('第一轮');
  expect(readSummary(f.ledger.db, 'all')?.text).toBe('摘要2');
  expect(f.ledger.db.prepare('SELECT runs FROM history_summaries').get()).toEqual({ runs: 2 });
});

it('压缩没跑完时来了新一轮：照旧带旧摘要和全部原文，回合不等', async () => {
  const gate = createGate(); let started = 0;
  const f = yuanFixture({ compactModel: async () => { started++; await gate.wait; return '新摘要'; } });
  seed(f, 1, 'old');
  const upto = f.replies()[0]?.event_id ?? '';
  saveSummary(f.ledger.db, 'all', { text: '旧摘要甲乙', uptoEventId: upto });
  seed(f, 31);
  f.fake.plan.push({ text: '一' }); f.say('第一轮');
  await waitFor(() => started === 1);
  f.fake.plan.push({ text: '二' }); f.say('第二轮');
  await waitFor(() => f.replies().some(e => e.text === '二'));
  const body = f.fake.requests.at(-1)?.body ?? '';
  expect(body).toContain('旧摘要甲乙'); expect(body).not.toContain('新摘要');
  expect(body).toContain(mark('p', 0)); expect(body).not.toContain(mark('old', 0));
  expect(started).toBe(1);
  gate.release(); await f.yuan.settled();
  expect(readSummary(f.ledger.db, 'all')?.text).toBe('新摘要');
});

it('压缩模型出错：摘要表不动，记一行日志；下一次有回话发出时再试', async () => {
  let fail = true; let calls = 0;
  const f = yuanFixture({ compactModel: async () => { calls++; if (fail) throw new Error('挂了'); return '摘要'; } });
  seed(f, 31); await turn(f);
  expect(calls).toBe(1); expect(readSummary(f.ledger.db, 'all')).toBeNull();
  expect(logged(f.dataDir, 'compact_failed')).toBe(true);
  fail = false; await turn(f);
  expect(calls).toBe(2); expect(readSummary(f.ledger.db, 'all')?.text).toBe('摘要');
});

it('存量 20 万：不等新回合连着折到 3 万以内，每次喂的新对话不超过 6 万', async () => {
  const s = stubModel(); const f = yuanFixture({ compactModel: s.model });
  seed(f, 200); await turn(f);
  expect(f.fake.requests).toHaveLength(1);
  expect(s.calls.length).toBeGreaterThanOrEqual(3);
  for (const [i, call] of s.calls.entries()) {
    expect(section(call.prompt, '已有摘要')).toBe(i === 0 ? '（无）' : `摘要${i}`);
    // 每行多出「时间 | 谁 | 」十来个 token，按条数放宽。
    const fold = section(call.prompt, '要压缩的新对话');
    expect(estimateTokens(fold)).toBeLessThanOrEqual(FOLD_MAX + fold.split('\n').length * 12);
  }
  const row = readSummary(f.ledger.db, 'all');
  expect((row?.tokens ?? 0) + tokens(raw(f))).toBeLessThanOrEqual(HISTORY_BUDGET);
  expect(row?.text).toBe(`摘要${s.calls.length}`);
});

it('确定性汇报发出后历史过线：也会压', async () => {
  const s = stubModel(); const f = yuanFixture({ compactModel: s.model });
  seed(f, 31);
  const id = 'report:thr-main:1'; const text = '1 个任务：改按钮 已完成。';
  f.ledger.db.prepare('INSERT INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(id, id, 'thr-main', '[]', text);
  f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,body,created_at) VALUES(?,'report','thr-main',?,?)").run(id, text, new Date().toISOString());
  f.yuan.report(Date.now()); await f.yuan.settled();
  expect(f.replies().at(-1)?.text).toBe(text);
  expect(f.fake.requests).toHaveLength(0);
  expect(s.calls).toHaveLength(1);
  expect(readSummary(f.ledger.db, 'all')?.text).toBe('摘要1');
});

it.skipIf(!filterAvailable)('forget 清空摘要表，之后从擦过的流水重折（走真的整理模型调用，记 compact 角色）', async () => {
  const f = forgetFixture();
  saveSummary(f.ledger.db, 'all', { text: '主人做过外贸', uptoEventId: 'evt-gone' });
  const { proposal } = await f.propose();
  expect(f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal)).toMatchObject({ ok: true });
  expect(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM history_summaries').get()).toEqual({ n: 0 });
  expect(readFileSync(join(f.dataDir, 'ledger.db')).includes(Buffer.from('外贸'))).toBe(false);

  seed(f, 31);
  const before = f.fake.requests.length;
  f.fake.plan.push({ text: '在' }, { text: '擦过之后的摘要' });
  await f.say('再聊');
  expect(f.fake.requests).toHaveLength(before + 2);
  const compactBody = f.fake.requests.at(-1)?.body ?? '';
  expect(compactBody).toContain(mark('p', 0)); expect(compactBody).not.toContain('外贸');
  expect(readSummary(f.ledger.db, 'all')?.text).toBe('擦过之后的摘要');
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE role='compact'").get()).toEqual({ n: 1 });
});

it('关 core 时压缩还在跑：中止它，不报错，不记失败', async () => {
  let started = false;
  const f = yuanFixture({ compactModel: (_s, _p, signal) => new Promise((_, reject) => {
    started = true; signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) });
  seed(f, 31);
  f.fake.plan.push({ text: '在' }); f.say('在吗');
  await waitFor(() => started);
  await expect(f.yuan.close()).resolves.toBeUndefined();
  expect(readSummary(f.ledger.db, 'all')).toBeNull();
  expect(logged(f.dataDir, 'compact_failed')).toBe(false);
});

it('没配能用的整理模型：不压缩，不记失败，历史照旧', async () => {
  const f = yuanFixture();
  f.config.providers.nokey = { base_url: f.fake.baseUrl, api: 'openai-completions', key: { source: 'env', name: 'YUAN_NO_SUCH_KEY' } };
  f.config.models.consolidate = { provider: 'nokey', model: 'deepseek-flash', thinking: 'off' };
  f.config.models.fallback = null;
  seed(f, 31); await turn(f); await turn(f);
  expect(f.fake.requests).toHaveLength(2);
  expect(f.fake.requests[1]?.body).toContain(mark('p', 0));
  expect(readSummary(f.ledger.db, 'all')).toBeNull();
  expect(logged(f.dataDir, 'compact_failed')).toBe(false);
});

function scripted(...outs: string[]) {
  const calls: { system: string; prompt: string }[] = [];
  const complete = async (system: string, prompt: string) => { calls.push({ system, prompt }); return outs[calls.length - 1] ?? ''; };
  return { calls, complete };
}
const folded = () => [user(0, '要折的话'), reply(1, [0])];

it('compact：摘要在上限以内，只调一次模型，原样返回', async () => {
  const s = scripted('不长的摘要');
  expect(await compact({ prior: '旧', fold: folded(), complete: s.complete })).toBe('不长的摘要');
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]?.prompt).toContain('【要压缩的新对话】');
});

it('compact：摘要超长，用删减提示词再调一次，带实际长度、上限和目标，返回第二次的结果', async () => {
  const long = '长'.repeat(9_000);
  const s = scripted(long, '压短了的摘要');
  expect(await compact({ prior: '旧', fold: folded(), complete: s.complete })).toBe('压短了的摘要');
  expect(s.calls).toHaveLength(2);
  const second = s.calls[1]?.prompt ?? '';
  expect(second.startsWith(`下面这份摘要太长了：按估算有 ${estimateTokens(long)} 字`)).toBe(true);
  expect(second).toContain(`上限是 ${SUMMARY_CAP} 字`); expect(SUMMARY_CAP).toBe(8_000);
  expect(second).toContain('6000 字以内');
  expect(second.endsWith(`【摘要】\n${long}`)).toBe(true);
  expect(second).not.toContain('【要压缩的新对话】');
});

it('compact：删减后还超长，不再调第三次，原样返回第二次的结果', async () => {
  const second = '仍'.repeat(8_500);
  const s = scripted('长'.repeat(9_000), second, '不该出现');
  expect(await compact({ prior: '', fold: folded(), complete: s.complete })).toBe(second);
  expect(s.calls).toHaveLength(2);
});

// 纯函数：末尾一串还没人答的事件，后来的回复会把它答的那条挪到组里、别的排到前面；边界落在它们中间就会重复或丢。
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const base = (n: number, text: string) => ({ event_id: `evt-${n}`, device_id: 'mac', device_seq: n, thread_id: 'thr-main', parent_event_id: null, occurred_at: at(n), recorded_at: at(n), text });
const user = (n: number, text: string): ArchiveEvent => ({ ...base(n, text), type: 'user_message', actor: 'banz' });
const reply = (n: number, inbound: number[]): ArchiveEvent => ({ ...base(n, '好'), type: 'assistant_message', actor: 'yuan', turn_id: `turn-${n}`, inbound_ids: inbound.map(i => `evt-${i}`) });
const fact = (n: number): ArchiveEvent => ({ ...base(n, '工人回报：跑完了'), type: 'task_event', actor: 'worker', ticket_id: 'tkt-a' });

it('边界只落在回复上：末尾那条没人引用的工人回报不丢也不进两次', () => {
  const events: ArchiveEvent[] = [];
  for (let i = 0; i < 31; i++) events.push(user(2 * i, FILLER), reply(2 * i + 1, [2 * i]));
  events.push(user(100, '〔待答〕'), fact(101), user(102, '乙'.repeat(2500)));
  const first = rawHistory({ events, summary: null, tasks: [], pendingIds: [] });
  const plan = planCompaction(first, 0);
  expect(plan && first.find(e => e.event_id === plan.uptoEventId)?.type).toBe('assistant_message');
  const later = [...events, reply(103, [100])];
  const after = rawHistory({ events: later, summary: { text: '摘要', uptoEventId: plan?.uptoEventId ?? '' }, tasks: [], pendingIds: [] });
  for (const id of ['evt-100', 'evt-101', 'evt-102']) {
    const seen = [...plan?.fold ?? [], ...after].filter(e => e.event_id === id);
    expect(seen, id).toHaveLength(1);
  }
  expect(planCompaction(first, HISTORY_BUDGET - tokens(first))).toBeNull();
});

it('最旧那一组自己就超过 6 万也折它；后面不够 1 万原文就不折', () => {
  const huge = [user(0, '丙'.repeat(FOLD_MAX + 10)), reply(1, [0]), user(2, '丁'.repeat(KEEP_RAW)), reply(3, [2])];
  expect(planCompaction(huge, 0)?.uptoEventId).toBe('evt-1');
  const tight = [user(0, '丙'.repeat(HISTORY_BUDGET)), reply(1, [0]), user(2, '丁'.repeat(KEEP_RAW - 10)), reply(3, [2])];
  expect(planCompaction(tight, 0)).toBeNull();
});

it('摘要写超 8 千按 8 千算：2 万的摘要不让原文 2.1 万被折；原文 2.3 万照折，和摘要正好 8 千一个结论', () => {
  const pairs = (chars: number) => [user(0, '丙'.repeat(chars - KEEP_RAW)), reply(1, [0]), user(2, '丁'.repeat(KEEP_RAW)), reply(3, [2])];
  const small = pairs(21_000); const large = pairs(23_000);
  expect(planCompaction(small, 20_000)).toBeNull();
  expect(planCompaction(large, 20_000)?.uptoEventId).toBeTruthy();
  expect(planCompaction(large, SUMMARY_CAP)?.uptoEventId).toBe(planCompaction(large, 20_000)?.uptoEventId);
});
