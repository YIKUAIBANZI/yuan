import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UsageRangeId, UsageResponse } from '@yuan/shared';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { mountSettings, type SettingsDeps } from '../src/settings/http.ts';
import { applySettings, type Live } from '../src/settings/store.ts';
import { usageView, usedToday } from '../src/settings/usage.ts';
import { testConfig, testWorkers } from './helpers.ts';

let dir: string; let ledger: Ledger; let live: Live; let app: Hono; let deps: SettingsDeps;
const emitted: unknown[] = [];
const tz = 'Asia/Shanghai';
const DAY = 86400000;
// 今天中午（本地）往前推 n 天，避开日界。
const at = (back: number) => new Date(Date.parse(`${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)}T04:00:00Z`) - back * DAY).toISOString();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-settings-usage-'));
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.timezone = tz;
  ledger = new Ledger(dir);
  live = { config, workers: testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }), watchdog: watchdogSchema.parse({}) };
  deps = { dataDir: dir, ledger, live, env: {}, emit: (e: unknown) => emitted.push(e), apiModels: () => [] } as unknown as SettingsDeps;
  app = new Hono(); mountSettings(app, deps);
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const call = (provider: string, model: string, input: number, output: number, usd: number | null, when: string) =>
  ledger.db.prepare(`INSERT INTO model_calls (role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, cost_usd, at)
    VALUES ('brain', ?, ?, 1, ?, 0, ?, ?, ?, ?)`).run(provider, model, input, input, output, usd, when);
const pickBrain = (brain: string, model: string) => ledger.db.prepare('INSERT INTO brain_picks(brain, model, effort, updated_at) VALUES (?,?,NULL,?)').run(brain, model, '2026-12-01');
let n = 0;
const ticket = (worker: string, total: number, when: string) => {
  const id = `tkt-${++n}`;
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,usage,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(id, 't', 'g', 'ended', '{}', JSON.stringify({ input: total, cache_read: 0, cache_write: 0, output: 0, total }), when, when);
  ledger.db.prepare("INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES (?,?,?,?,?)").run(`a-${n}`, id, worker, 'mac', 'ended');
};
const get = async () => await (await app.request('/api/settings/usage')).json() as UsageResponse;
const put = (body: object) => app.request('/api/settings/usage/limits', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function seed() {
  call('anthropic', 'claude-x', 800, 200, null, at(0));
  call('local', 'deepseek-flash', 3000, 1000, 0.5, at(0));
  call('local', 'deepseek-flash', 1000, 0, 0.25, at(1));
  ticket('claude-code', 5000, at(0));
  ticket('codex', 2000, at(1));
}

it('用量页：按家分、钱按单价现算（不读记下的 cost_usd）、没单价的单列', async () => {
  seed();
  const u = await get();
  expect(u.range).toBe('7d');
  // deepseek-flash 两笔都在低谷（UTC 04:00），半价。claude-code、codex 两个工人都没挑模型：没有单价。
  expect(u.total).toMatchObject({ tokens: 13000, estimated: false, unpriced_tokens: 8000, turns: 0, tickets: 2 });
  expect(u.total.usd).toBeCloseTo(0.0012, 8);
  expect(u.families.map((f) => [f.id, f.tone, f.tokens])).toEqual([['local', 6, 5000], ['claude', 1, 5000], ['codex', 0, 2000], ['anthropic', 5, 1000]]);
  expect(u.calendar.families.find((f) => f.id === 'local')?.points.map((p) => p.tokens).slice(-2)).toEqual([1000, 4000]);
  expect(u.limits.day.used).toBe(10000);
  expect(u.limits.ticket.used).toBe(5000);
});

it('订阅额度：每家每个窗口取最新一条，过了周期的不给；刷新先现读一次', async () => {
  const soon = new Date(Date.now() + 3600000).toISOString();
  quotaSample(ledger, { who: 'brain:codex', window: 'primary', windowMins: 300, usedPct: 10, resetsAt: soon, at: new Date(Date.now() - 60000).toISOString() });
  quotaSample(ledger, { who: 'brain:codex', window: 'primary', windowMins: 300, usedPct: 30, resetsAt: soon });
  quotaSample(ledger, { who: 'brain:claude', window: 'five_hour', windowMins: 300, usedPct: 50, resetsAt: new Date(Date.now() - 1000).toISOString() });
  const quota = vi.fn(async () => {}); deps.quota = quota;
  expect((await app.request('/api/settings/usage/refresh', { method: 'POST' })).status).toBe(204);
  const u = await get();
  expect(quota).toHaveBeenCalledOnce();
  expect(u.quotas).toMatchObject([{ id: 'codex', label: 'Codex', quotas: [{ window: 'primary', label: '5 小时', left_pct: 70, resets_at: soon }] }]);
  expect(u.quotas[0]?.quotas[0]?.elapsed).toBeCloseTo(0.8, 2);
});

it('改上限：只改给了的那个；每张票的跟到巡检；null 是不设；重启后还在', async () => {
  live.watchdog.budget.tokens = 900000;
  expect((await put({ day: 3000000 })).status).toBe(200);
  expect(live.watchdog.budget.tokens).toBe(900000);
  let u = await get();
  expect(u.limits.day.tokens).toBe(3000000); expect(u.limits.ticket.tokens).toBe(900000);
  await put({ ticket: 700000 });
  expect(live.watchdog.budget.tokens).toBe(700000);
  u = await get(); expect(u.limits.day.tokens).toBe(3000000);
  await put({ day: null, ticket: null });
  expect(live.watchdog.budget.tokens).toBeNull();
  u = await get(); expect(u.limits.day.tokens).toBeNull(); expect(u.limits.ticket.tokens).toBeNull();
  await put({ ticket: 600000 });
  const restarted: Live = { config: live.config, workers: live.workers, watchdog: watchdogSchema.parse({}) };
  applySettings(ledger, restarted);
  expect(restarted.watchdog.budget.tokens).toBe(600000);
  expect((await put({ ticket: 0 })).status).toBe(400);
  expect((await put({ day: 1.5 })).status).toBe(400);
});

it('尺子：默认画到整数，用量或上限超了就往上撑到好念的数', async () => {
  let u = await get();
  expect(u.limits.ticket).toMatchObject({ max: 5_000_000, step: 100_000 }); expect(u.limits.day).toMatchObject({ max: 50_000_000, step: 1_000_000 });
  ticket('codex', 7_300_000, at(0));
  await put({ day: 60_000_000 });
  u = await get();
  expect(u.limits.ticket).toMatchObject({ used: 7_300_000, max: 10_000_000, step: 200_000 });
  expect(u.limits.day.max).toBe(100_000_000);
});

it('每天的上限：过线不再派新活并说明数字；没过线或没设照常派', async () => {
  let turn = 0;
  const taskTool = () => taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer: new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: tz }), workers: live.workers, dataDir: dir, deviceId: 'mac', turnId: `x${++turn}`, threadId: 'thr', timezone: tz, wake: vi.fn(), updated: vi.fn() }).find((t) => t.name === 'dispatch_task');
  const dispatch = async () => (await taskTool()?.execute('c', { title: ['写点东西', '算一笔账', '查明天天气', '画张海报'][turn - 1], goal: '做', worker: Object.keys(live.workers.workers)[0] }))?.details as Record<string, unknown>;
  mkdirSync(join(dir, 'workspace/tasks'), { recursive: true });
  call('local', 'deepseek-flash', 2_000_000, 500_000, 0, at(0));
  expect(usedToday(ledger, tz)).toBe(2_500_000);
  expect(await dispatch()).toMatchObject({ ok: true });
  await put({ day: 3_000_000 });
  expect(await dispatch()).toMatchObject({ ok: true });
  await put({ day: 2_500_000 });
  const refused = await dispatch();
  expect(refused).toMatchObject({ ok: false, code: 'day_limit' });
  expect(refused.reason).toContain('250 万');
  await put({ day: null });
  expect(await dispatch()).toMatchObject({ ok: true });
});

// —— 以下用固定的「现在」：本地（Asia/Shanghai）2026-12-02 20:30，不随真实时间变。——
const NOW = new Date('2026-12-02T12:30:00Z');
const D0 = '2026-12-02T12:00:00Z'; const D1 = '2026-12-01T12:00:00Z';
const view = (range: UsageRangeId = '7d', day?: string) => usageView(deps, { range, day }, NOW);
const opus = 'claude-opus-5-5';
// miss、hit、write 加起来是 input_tokens。
const cache = (provider: string, model: string, p: { miss: number; hit?: number; write?: number; out?: number }, when: string, role = 'brain', turn: string | null = null) =>
  ledger.db.prepare(`INSERT INTO model_calls (turn_id, role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(turn, role, provider, model, p.miss + (p.hit ?? 0) + (p.write ?? 0), p.hit ?? 0, p.miss, p.out ?? 0, when);

it('时间段：7、30、90 天和 1 年各只算到自己的头一天，范围外不计', () => {
  for (const when of [D0, D1, '2026-11-26T12:00:00Z', '2026-11-25T12:00:00Z', '2026-11-22T12:00:00Z', '2026-10-03T12:00:00Z', '2026-08-20T12:00:00Z']) cache('claude', opus, { miss: 100 }, when);
  expect(view('7d').total.tokens).toBe(300);
  expect(view('30d').total.tokens).toBe(500);
  expect(view('90d').total.tokens).toBe(600);
  expect(view('1y').total.tokens).toBe(700);
  expect(view().ranges.map((r) => r.id)).toEqual(['7d', '30d', '90d', '1y']);
});

it('四种词元：输入、读缓存、写缓存、输出各自的数和钱；估算', () => {
  cache('claude', opus, { miss: 600, hit: 300, write: 100, out: 50 }, D0);
  const u = view();
  expect(u.split.tokens).toEqual({ input: 600, cache_read: 300, cache_write: 100, output: 50 });
  // opus 每百万：输入 4、读缓存 0.2、写缓存 5、输出 20。
  expect(u.split.usd?.input).toBeCloseTo(0.0024, 9); expect(u.split.usd?.cache_read).toBeCloseTo(0.00006, 9);
  expect(u.split.usd?.cache_write).toBeCloseTo(0.0005, 9); expect(u.split.usd?.output).toBeCloseTo(0.001, 9);
  expect(u.total).toMatchObject({ tokens: 1050, estimated: true, unpriced_tokens: 0 });
  expect(u.total.usd).toBeCloseTo(0.00396, 9);
});

it('没单价的：混进来的只算词元，不进钱；全没单价时钱都是 null', () => {
  cache('claude', 'claude-mystery-1', { miss: 200, out: 30 }, D0);
  let u = view();
  expect(u.total).toMatchObject({ tokens: 230, usd: null, estimated: false, unpriced_tokens: 230 });
  expect(u.split.usd).toBeNull();
  expect(u.families[0]).toMatchObject({ usd: null }); expect(u.calendar.families[0]?.points.every((p) => p.usd === 0)).toBe(true);
  expect(u.models[0]?.usd).toBeNull();
  cache('claude', opus, { miss: 1000, out: 100 }, D0);
  u = view();
  expect(u.total).toMatchObject({ tokens: 1330, estimated: true, unpriced_tokens: 230 });
  expect(u.total.usd).toBeCloseTo(0.006, 9);
});

it('家：颜色不随时间段和选的那天变；词元多的在前；对话数只数前台大脑的不同一轮，票数数票', () => {
  pickBrain('claude', opus);
  cache('claude', opus, { miss: 100 }, D0, 'brain', 't1');
  cache('claude', opus, { miss: 100 }, D0, 'brain', 't1');
  cache('claude', opus, { miss: 100 }, D1, 'brain', 't2');
  cache('claude', opus, { miss: 100 }, D1, 'consolidate', 't3');
  cache('local', 'deepseek-flash', { miss: 200, out: 100 }, D1);
  // 90 天以前的一家，名字排在最前面：只有 1 年那档看得到，不能挤掉别家的号。
  cache('aaa', 'm', { miss: 10 }, '2026-08-20T12:00:00Z');
  ticket('claude-code', 500, D0); ticket('claude-code', 500, D1); ticket('codex', 200, D0);
  const base = view();
  expect(base.families.map((f) => [f.id, f.tone, f.tokens, f.turns, f.tickets])).toEqual([['claude', 1, 1400, 2, 2], ['local', 5, 300, 0, 0], ['codex', 0, 200, 0, 1]]);
  expect(base.total).toMatchObject({ tokens: 1900, turns: 2, tickets: 3 });
  const tones = (u: UsageResponse) => Object.fromEntries(u.families.map((f) => [f.id, f.tone]));
  expect(tones(view('30d'))).toEqual({ claude: 1, local: 5, codex: 0 });
  expect(tones(view('90d'))).toEqual({ claude: 1, local: 5, codex: 0 });
  expect(tones(view('1y'))).toEqual({ claude: 1, local: 5, codex: 0, aaa: 6 });
  expect(tones(view('7d', '2026-12-01'))).toEqual({ claude: 1, local: 5 });
});

it('选某天：合计、各家、四种词元、型号、用途只算那天；各家带 24 个钟点；日历不变', () => {
  pickBrain('claude', opus);
  cache('claude', opus, { miss: 100 }, D0, 'brain', 't1');
  cache('claude', opus, { miss: 30 }, '2026-12-02T01:00:00Z', 'consolidate');
  cache('local', 'deepseek-flash', { miss: 50 }, D0, 'brain', 't2');
  cache('claude', opus, { miss: 1000 }, D1, 'brain', 't3');
  ticket('codex', 200, D0);
  const u = view('7d', '2026-12-02');
  expect(u.day).toBe('2026-12-02');
  expect(u.total).toMatchObject({ tokens: 380, turns: 2, tickets: 1 });
  expect(u.families.map((f) => [f.id, f.tokens])).toEqual([['codex', 200], ['claude', 130], ['local', 50]]);
  expect(u.split.tokens).toEqual({ input: 380, cache_read: 0, cache_write: 0, output: 0 });
  expect(u.models.map((m) => [m.family, m.tokens])).toEqual([['codex', 200], ['claude', 130], ['local', 50]]);
  expect(u.roles.map((r) => [r.label, r.tokens])).toEqual([['工人', 200], ['对话', 150], ['整理记忆', 30]]);
  const hours = u.families.map((f) => f.hours ?? []);
  expect(hours.map((h) => h.length)).toEqual([24, 24, 24]);
  expect(hours.map((h) => h.reduce((s, p) => s + p.tokens, 0))).toEqual([200, 130, 50]);
  expect([hours[1]?.[9]?.tokens, hours[1]?.[20]?.tokens]).toEqual([30, 100]);
  expect(u.calendar).toEqual(view().calendar);
  expect(view().families[0]).not.toHaveProperty('hours');
});

it('明细：型号页并工人的票，不知道型号的每家各一行「未知型号」；用途页中文，工人并成一行', () => {
  pickBrain('claude', opus);
  cache('claude', opus, { miss: 100 }, D0, 'brain', 't1');
  cache('local', 'deepseek-flash', { miss: 50 }, D1, 'consolidate');
  ticket('claude-code', 1000, D0); ticket('codex', 400, D0); ticket('ghost', 20, D1);
  const u = view();
  expect(u.models.map((r) => [r.label, r.family, r.tokens])).toEqual([[opus, 'claude', 1100], ['未知型号', 'codex', 400], ['deepseek-flash', 'local', 50], ['未知型号', 'other', 20]]);
  expect(u.roles.map((r) => [r.label, r.tokens])).toEqual([['工人', 1420], ['对话', 100], ['整理记忆', 50]]);
});

const antigravity = () => { live.workers.workers['antigravity'] = { adapter: 'acp', agent: 'antigravity', executable: 'agy' }; };
// 给某张票的接活记录（默认刚建的那条）记一条开工核对，里面带工人实际报的型号。
const ran = (model: string, assignment = `a-${n}`) =>
  ledger.db.prepare("INSERT INTO worker_events (assignment_id, kind, payload, at) VALUES (?, 'init_verified', ?, ?)").run(assignment, JSON.stringify({ model }), D0);
const models = () => view().models.map((r) => [r.label, r.tokens]);

it('没点名也没挑默认的工人票：按开工报的型号记名、估钱', () => {
  antigravity();
  ticket('antigravity', 1_000_000, D0); ran('gemini-4-neon');
  const u = view();
  expect(models()).toEqual([['gemini-4-neon', 1_000_000]]);
  expect(u.total).toMatchObject({ estimated: true, unpriced_tokens: 0 });
  expect(u.total.usd).toBeCloseTo(3, 9);
});

it('默认后来换过：票按实际报的型号算，不按现在挑的', () => {
  antigravity();
  ticket('antigravity', 1_000_000, D0); ran('gemini-4-neon');
  pickBrain('antigravity', 'gemini-helium');
  expect(models()).toEqual([['gemini-4-neon', 1_000_000]]);
  expect(view().total.usd).toBeCloseTo(3, 9);
});

it('挑的是别名、报的是全名：和没报型号的票并成一行别名', () => {
  pickBrain('claude', 'opus');
  ticket('claude-code', 1000, D0); ran('claude-opus-5-5');
  ticket('claude-code', 500, D0);
  expect(models()).toEqual([['opus', 1500]]);
});

it('同一张票换过工人：用最后接活那个工人报的型号', () => {
  antigravity();
  ticket('claude-code', 1_000_000, D0); ran('claude-opus-5-5');
  ledger.db.prepare("INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES ('a-next',?,'antigravity','mac','ended')").run(`tkt-${n}`);
  ran('gemini-4-neon', 'a-next');
  expect(models()).toEqual([['gemini-4-neon', 1_000_000]]);
  expect(view().total.usd).toBeCloseTo(3, 9);
});

it('订阅额度读数：最新的一条、过期不给、剩多少夹在 0 到 100、走过多少、叫法、归到哪家、短窗口在前', () => {
  const t = (mins: number) => new Date(NOW.getTime() + mins * 60000).toISOString();
  const sample = (who: string, window: string, windowMins: number | null, usedPct: number, resetsAt: string | null, at: string) => quotaSample(ledger, { who, window, windowMins, usedPct, resetsAt, at });
  sample('brain:claude', 'five_hour', 300, 10, t(60), t(-120)); sample('brain:claude', 'five_hour', 300, 30, t(60), t(-60));
  sample('claude-code', 'five_hour', 300, 40, t(60), t(-30));
  sample('brain:claude', 'seven_day', null, 120, t(2880), t(-10));
  sample('brain:claude', 'seven_day_overage_included', 10080, 0, t(1440), t(-10));
  sample('brain:claude', 'seven_day_sonnet', 10080, 5, t(-60), t(-10));
  sample('brain:codex', 'secondary', 10080, 5, null, t(-10)); sample('brain:codex', 'primary', 300, 20, t(150), t(-10));
  sample('nobody', 'five_hour', 300, 1, t(60), t(-10)); sample('subagent', 'five_hour', 300, 1, t(60), t(-10));
  const { quotas } = view();
  expect(quotas.map((g) => [g.id, g.label, g.tone])).toEqual([['claude', 'Claude', 1], ['codex', 'Codex', 0]]);
  const [claude, codex] = quotas.map((g) => g.quotas);
  // 工人名 claude-code 归到 claude，读得更晚，盖过 brain:claude 的那条。
  expect(claude?.map((q) => [q.window, q.label, q.left_pct])).toEqual([['five_hour', '5 小时', 60], ['seven_day_overage_included', '每周 · Fable', 100], ['seven_day', '每周', 0]]);
  expect(claude?.[0]?.read_at).toBe(t(-30)); expect(claude?.[0]?.elapsed).toBeCloseTo(0.8, 6);
  expect(claude?.[1]?.elapsed).toBeCloseTo(1 - 1 / 7, 6);
  expect(claude?.[2]).not.toHaveProperty('elapsed'); expect(claude?.[2]?.resets_at).toBe(t(2880));
  expect(codex?.map((q) => [q.window, q.label, q.left_pct])).toEqual([['primary', '5 小时', 80], ['secondary', '每周', 95]]);
  expect(codex?.[0]?.elapsed).toBeCloseTo(0.5, 6); expect(codex?.[1]).not.toHaveProperty('elapsed');
});

it('Antigravity 的额度：组名用 agent 的目录名，行名带上组（去掉 models），先按组再按窗口长度', () => {
  const t = (mins: number) => new Date(NOW.getTime() + mins * 60000).toISOString();
  const sample = (window: string, windowMins: number, usedPct: number) => quotaSample(ledger, { who: 'brain:antigravity', window, windowMins, usedPct, resetsAt: t(600), at: t(-10) });
  sample('Gemini Models/10080', 10080, 44); sample('Gemini Models/300', 300, 9);
  sample('Claude and GPT models/10080', 10080, 50); sample('Claude and GPT models/300', 300, 0);
  const { quotas } = view();
  expect(quotas.map((g) => [g.id, g.label])).toEqual([['antigravity', 'Antigravity']]);
  expect(quotas[0]?.quotas.map((q) => [q.label, q.left_pct])).toEqual([['5 小时 · Claude and GPT', 100], ['每周 · Claude and GPT', 50], ['5 小时 · Gemini', 91], ['每周 · Gemini', 56]]);
});

it('额度的档：5 小时是 short、每周是 week，只管一个型号的周额度没有', () => {
  const sample = (who: string, window: string, windowMins: number) => quotaSample(ledger, { who, window, windowMins, usedPct: 10, resetsAt: null, at: NOW.toISOString() });
  sample('brain:claude', 'five_hour', 300); sample('brain:claude', 'seven_day', 10080); sample('brain:claude', 'seven_day_opus', 10080);
  sample('brain:codex', 'primary', 300); sample('brain:codex', 'secondary', 10080);
  const slots = Object.fromEntries(view().quotas.flatMap((g) => g.quotas.map((q) => [`${g.id}/${q.window}`, q.slot ?? null])));
  expect(slots).toEqual({ 'claude/five_hour': 'short', 'claude/seven_day': 'week', 'claude/seven_day_opus': null, 'codex/primary': 'short', 'codex/secondary': 'week' });
});

it('没报重置时间的读数：比自己的窗口还老就不给，不然会一直停在那里', () => {
  const at = (mins: number) => new Date(NOW.getTime() - mins * 60000).toISOString();
  const sample = (window: string, windowMins: number, mins: number) => quotaSample(ledger, { who: 'brain:antigravity', window, windowMins, usedPct: 0, resetsAt: null, at: at(mins) });
  sample('Claude and GPT models/300', 300, 301); sample('Gemini Models/300', 300, 299);
  expect(view().quotas[0]?.quotas.map((q) => q.label)).toEqual(['5 小时 · Gemini']);
});

it('用量页的参数：带着时间段和那天回；参数不对 400', async () => {
  const now = new Date();
  const today = new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  cache('claude', opus, { miss: 100 }, now.toISOString());
  const u = await (await app.request(`/api/settings/usage?range=30d&day=${today}`)).json() as UsageResponse;
  expect([u.range, u.day, u.total.tokens]).toEqual(['30d', today, 100]);
  for (const q of ['range=24h', 'range=', 'day=2026-13-01', 'day=abc']) {
    const g = await app.request(`/api/settings/usage?${q}`); expect(g.status, q).toBe(400); expect(await g.json()).toEqual({ error: '参数无效' });
  }
});
