import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CoreEvent } from '@yuan/shared';
import type { Config } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { memoryBaseUrl, memoryModelReady, setMemoryPick } from '../src/memory/llm.ts';
import { addWorkerUsage } from '../src/metrics/calls.ts';
import { monthFull, monthSpend, noteMonth } from '../src/metrics/month.ts';
import { precheck } from '../src/policy/precheck.ts';
import { setSetting } from '../src/settings/store.ts';
import { pickWorker } from '../src/workers/pick.ts';
import { yuanFixture } from './agent-helpers.ts';
import { testConfig, testWorkers } from './helpers.ts';

let dir: string; let ledger: Ledger; let config: Config; const emitted: CoreEvent[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-month-'));
  config = testConfig(dir, 'http://127.0.0.1:1'); config.timezone = 'Asia/Shanghai';
  ledger = new Ledger(dir); emitted.length = 0;
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

// 本地（上海）12 月 15 日中午；这个月从 11-30T16:00Z 开始。
const NOW = new Date('2026-12-15T04:00:00Z');
const callIn = (l: Ledger) => (provider: string, usd: number | null, at: string, tokens = 1000) =>
  l.db.prepare(`INSERT INTO model_calls (role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, cost_usd, at)
    VALUES ('brain', ?, 'm', 1, ?, 0, ?, 0, ?, ?)`).run(provider, tokens, tokens, usd, at);
const cap = (l: Ledger, usd: number | null) => setSetting(l, 'budget', { ticket_tokens: null, day_tokens: null, month_usd: usd });
const lines = () => (ledger.db.prepare('SELECT text FROM chat_sys ORDER BY rowid').all() as { text: string }[]).map((r) => r.text);

it('只算本地这个月、走 API 密钥的；订阅的不算，没单价的单列', () => {
  const call = callIn(ledger);
  call('local', 1, '2026-11-30T16:00:00.000Z');
  call('api-1', 2, '2026-12-10T00:00:00.000Z');
  call('jev', 0.5, '2026-12-10T00:00:00.000Z');
  call('api-2', null, '2026-12-10T00:00:00.000Z', 700);
  call('local', 100, '2026-11-30T15:59:59.000Z');
  call('claude', 100, '2026-12-10T00:00:00.000Z');
  call('codex', null, '2026-12-10T00:00:00.000Z');
  expect(monthSpend(ledger, config, NOW)).toEqual({ usd: 3.5, unpriced: 700 });
});

it('自带工人花的钱记在票上，按花的那个月算；订阅工人的不记', () => {
  const add = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0 };
  for (const id of ['a', 'b']) ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'t','g','running','{}',?,?)").run(id, NOW.toISOString(), NOW.toISOString());
  addWorkerUsage(ledger, 'a', add, { provider: 'api-1', model: 'claude-opus-5-5', month: '2026-11' });
  addWorkerUsage(ledger, 'a', add, { provider: 'api-1', model: 'claude-opus-5-5', month: '2026-12' });
  addWorkerUsage(ledger, 'a', add, { provider: 'api-1', model: 'claude-opus-5-5', month: '2026-12' });
  addWorkerUsage(ledger, 'a', add, { provider: 'api-1', model: '没听过的', month: '2026-12' });
  addWorkerUsage(ledger, 'b', add);
  expect(monthSpend(ledger, config, NOW)).toEqual({ usd: 8, unpriced: 1_000_000 });
  // 总词元照旧，每张票、每天的上限接着用它。
  expect(JSON.parse((ledger.db.prepare("SELECT usage FROM tickets WHERE id='a'").get() as { usage: string }).usage)).toMatchObject({ input: 4_000_000, total: 4_000_000 });
});

it('到没到：没设不算到，花到那个数就到，下个月自己清零', () => {
  callIn(ledger)('local', 20, '2026-12-10T00:00:00.000Z');
  expect(monthFull(ledger, config, NOW)).toBeNull();
  setSetting(ledger, 'budget', { ticket_tokens: null, day_tokens: null });
  expect(monthFull(ledger, config, NOW)).toBeNull();
  cap(ledger, 20.5); expect(monthFull(ledger, config, NOW)).toBeNull();
  cap(ledger, 20); expect(monthFull(ledger, config, NOW)).toBe(20);
  expect(monthFull(ledger, config, new Date('2026-12-31T16:00:00Z'))).toBeNull();
});

it('八成和到顶各记一行，不重复；调高后重新算', () => {
  const call = callIn(ledger); const note = () => noteMonth(ledger, config, (e) => emitted.push(e), NOW);
  cap(ledger, 20);
  call('local', 15.9, '2026-12-10T00:00:00.000Z'); note();
  expect(lines()).toEqual([]);
  call('local', 0.12, '2026-12-11T00:00:00.000Z'); note(); note();
  expect(lines()).toEqual(['这个月花了 $16.02，到你设的上限（$20）的八成了']);
  call('local', 5, '2026-12-12T00:00:00.000Z'); note(); note();
  expect(lines()).toHaveLength(2);
  expect(lines()[1]).toContain('这个月花到你设的上限了（$20）');
  cap(ledger, 25); note(); note();
  expect(lines()[2]).toBe('这个月花了 $21.02，到你设的上限（$25）的八成了');
  expect(lines()).toHaveLength(3);
  expect(emitted.filter((e) => e.type === 'chat.sys')).toHaveLength(3);
});

it('到了：自带 API 工人不派，订阅的照派；没点名时跳过它', () => {
  const workers = testWorkers({ 'api-a': { adapter: 'yuan-agent', executable: 'bundled', model: 'api-a' }, 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const day = (monthFull: number | null) => ({ ledger, timezone: 'Asia/Shanghai', monthFull });
  expect(precheck({ worker: 'api-a' }, workers, day(null))).toMatchObject({ ok: true });
  const refused = precheck({ worker: 'api-a' }, workers, day(20));
  expect(refused).toMatchObject({ ok: false, code: 'month_limit' });
  expect((refused as { reason: string }).reason).toContain('$20');
  expect(precheck({ worker: 'claude-code' }, workers, day(20))).toMatchObject({ ok: true });
  const ctx = { ledger, env: {}, apiModels: () => [{ id: 'api-a', label: 'x', spec: {} }] as never };
  expect(pickWorker({ ...ctx, monthFull: () => null }, workers, NOW)).toEqual({ worker: 'api-a' });
  expect(pickWorker({ ...ctx, monthFull: () => 20 }, workers, NOW)).toEqual({ worker: 'claude-code' });
});

it('后台调用：到了就当没有 API 模型；挑的是订阅 CLI 时照用', async () => {
  let full = false; const env = { YUAN_TEST_KEY: 'fake' };
  setMemoryPick(config, async () => undefined, () => full);
  expect(await memoryModelReady({ config, env })).toBe(true);
  expect(await memoryBaseUrl(config)).toBe('http://127.0.0.1:1');
  full = true;
  expect(await memoryModelReady({ config, env })).toBe(false);
  expect(await memoryBaseUrl(config)).toBeUndefined();
  setMemoryPick(config, async () => ({ once: async () => undefined }) as never, () => full);
  expect(await memoryModelReady({ config, env })).toBe(true);
  expect(await memoryBaseUrl(config)).toBeNull();
});

it('只有 API 大脑：到了回一句、消息留着、不再叫模型；调高后接着答', async () => {
  const f = yuanFixture();
  const l = f.ledger;
  callIn(l)('local', 20, new Date().toISOString()); cap(l, 20);
  f.fake.plan.push({ text: '在的' });
  f.say('在吗'); await f.yuan.settled();
  const done = f.events.findLast((e) => e.type === 'chat.done');
  expect(done?.data).toMatchObject({ ok: false, text: '这个月花到你设的上限了（$20），消息我留着', action: 'usage' });
  expect(f.fake.requests).toHaveLength(0);
  // 还没调高：定时重试不空跑。
  const turns = () => (l.db.prepare('SELECT COUNT(*) AS n FROM turns').get() as { n: number }).n;
  const before = turns(); f.yuan.retryWaiting(); await f.yuan.settled();
  expect(turns()).toBe(before);
  cap(l, 50); f.yuan.retryWaiting(); await f.yuan.settled();
  expect(f.events.findLast((e) => e.type === 'chat.done')?.data).toMatchObject({ ok: true, text: '在的' });
});
