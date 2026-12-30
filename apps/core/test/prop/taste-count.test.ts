import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { lastRun } from '../../src/dream/runs.ts';
import { runDream } from '../../src/dream/run.ts';
import { signal } from '../../src/feedback/index.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { syncTastePrompt, tasteJob } from '../../src/taste/job.ts';
import { listTaste, proposeTaste, tasteViews, type TasteEvidence } from '../../src/taste/store.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';

afterEach(() => { vi.useRealTimers(); });

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-taste-')));
afterAll(() => ledger.close());
const HOUR = 3_600_000;
const from = Date.parse('2026-11-01T00:00:00Z');
// 上海不实行夏令时，主人的一天就是加八小时后的日期。
const ownerDay = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);

test('没挂上事件的证据按主人本地的一天算一件', async () => {
  let split = 0;
  await forAll((d) => [from + d.int(0, 24 * 20) * HOUR, from + d.int(0, 24 * 20) * HOUR], (times) => {
    ledger.db.exec('SAVEPOINT one');
    try {
      const evidence = times.map((ms, i): TasteEvidence => ({ episodeId: null, signalId: i + 1, quote: '话', at: new Date(ms).toISOString(), eventId: null }));
      const id = proposeTaste(ledger, { domain: 'work', rule: '先跑测试', evidence }, new Date(), 'Asia/Shanghai');
      const days = new Set(times.map(ownerDay)).size;
      if (days === 2) split++;
      expect(tasteViews(ledger, 'Asia/Shanghai').find((r) => r.id === id)?.episodes).toBe(days);
    } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
  }, { runs: 200 });
  expect(split).toBeGreaterThan(100);
});

function setup() {
  const f = memoryFixture();
  syncTastePrompt(f.ledger);
  const episode = (id: string) => f.ledger.db.prepare("INSERT OR IGNORE INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,'一件事','open','2026-11-01T00:00:00Z','in-1')").run(id);
  const say = (text: string, ep: string) => {
    const u = f.writer.user(text); f.ledger.recordUser(u); episode(ep);
    f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(ep, u.event_id);
    return u;
  };
  const reply = (rules: object[]) => f.fake.plan.push({ text: JSON.stringify({ rules }) });
  const ctx = () => ({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal });
  return { f, episode, say, reply, ctx };
}

test('一晚归纳里一条口味至多变一次状态', async () => {
  const { f, episode, say, reply, ctx } = setup();
  const old = ['01', '02', '03'].map((day): TasteEvidence => {
    episode(`old-${day}`); const at = `2026-11-${day}T08:00:00.000Z`;
    return { episodeId: `old-${day}`, signalId: signal(f.ledger, { episodeId: `old-${day}`, targetKind: 'reply', targetId: day, signal: 'correct', at }), quote: '旧话', at, eventId: null };
  });
  const id = proposeTaste(f.ledger, { domain: 'work', rule: '改完先跑测试', evidence: old });
  expect(listTaste(f.ledger)[0]?.status).toBe('active');
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now();
  vi.setSystemTime(start);
  const against = say('这次不用跑测试', 'ep-no');
  const support = ['a', 'b', 'c'].map((ep, i) => { vi.setSystemTime(start + (i + 1) * 60_000); return say('先跑测试', `ep-${ep}`); });
  vi.useRealTimers();
  reply([{ id, domain: 'work', rule: '改完先跑测试', against: [{ ref: against.event_id }], support: support.map((u) => ({ ref: u.event_id })) }]);
  const before = (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM learned').get() as { n: number }).n;
  const result = await tasteJob(ctx());
  expect(result.status).toBe('ok');
  const lines = f.ledger.db.prepare('SELECT line FROM learned ORDER BY id LIMIT -1 OFFSET ?').all(before);
  expect(lines.length).toBeLessThanOrEqual(1);
});

/** 一句句落盘要几百次 fsync：照 Writer 写出的第一行抄出其余的。 */
function backlog(f: ReturnType<typeof setup>['f']): string[] {
  const one = f.writer.user('第 1 句');
  const all = Array.from({ length: 320 }, (_, i) => ({ ...one, event_id: `evt-${one.device_id}-${String(i + 1).padStart(6, '0')}`, device_seq: i + 1, text: `第 ${i + 1} 句` }));
  const day = one.occurred_at.slice(0, 10);
  writeFileSync(join(f.dataDir, 'archive', day.slice(0, 4), day.slice(5, 7), `${day}.${encodeURIComponent(one.device_id)}.jsonl`), all.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return all.map((e) => e.event_id);
}

test('积压超过一批时，每句主人的话仍被归纳看过一次', async () => {
  const { f, reply, ctx } = setup();
  const ids = backlog(f);
  const run = () => runDream(['taste'], ctx(), { taste: tasteJob }, { day: '2026-12-02', interrupted: () => false });
  reply([]); reply([]);
  await run();
  expect(lastRun(f.ledger, 'taste')?.to_seq).toBeGreaterThanOrEqual(320);
  await run();
  const prompts = f.fake.requests.map((r) => r.body).join('');
  expect(ids.slice(-300).every((id) => prompts.includes(id))).toBe(true);
  expect(ids.filter((id) => !prompts.includes(id))).toEqual([]);
});

test('积压分几批看，后一批没跑成：前一批学到的留着，下次只接着看后一批', async () => {
  const { f, reply, ctx } = setup();
  const ids = backlog(f);
  const run = () => runDream(['taste'], ctx(), { taste: tasteJob }, { day: '2026-12-02', interrupted: () => false });
  reply([{ domain: 'work', rule: '改完先跑测试', support: [{ ref: ids[0] }] }]);
  for (let i = 0; i < 6; i++) f.fake.plan.push({ text: '读不出' });
  expect((await run())[0]?.status).toBe('failed');
  expect(listTaste(f.ledger)).toHaveLength(1);
  f.fake.plan.length = 0; reply([]);
  const from = f.fake.requests.length;
  expect((await run())[0]?.status).toBe('noop');
  const again = f.fake.requests.slice(from).map((r) => r.body).join('');
  expect(ids.filter((id) => again.includes(id))).toEqual(ids.slice(300));
  expect(listTaste(f.ledger)).toHaveLength(1);
});

test('归纳写完规则、还没记下这次运行就崩溃，重跑不产生重复的规则', async () => {
  const { f, say, reply, ctx } = setup();
  const u = say('先跑测试', 'ep-a');
  const rule = { domain: 'work', rule: '改完先跑测试', support: [{ ref: u.event_id }] };
  reply([rule]); reply([rule]);
  await tasteJob(ctx());
  // 运行记录由外层在任务返回后才写：这里不写，就是那一刻崩了。
  expect(lastRun(f.ledger, 'taste')).toBeFalsy();
  await tasteJob(ctx());
  expect(listTaste(f.ledger)).toHaveLength(1);
});

test('任何时区下，生效与否和看板上显示的件数是同一个数法', async () => {
  let active = 0; let candidate = 0;
  await forAll((d) => ({ zone: d.pick(['Asia/Shanghai', 'America/New_York', 'Pacific/Kiritimati', 'UTC']), times: d.list(() => from + d.int(0, 24 * 5) * HOUR, 1, 5) }), ({ zone, times }) => {
    ledger.db.exec('SAVEPOINT one');
    try {
      const evidence = times.map((ms, i): TasteEvidence => ({ episodeId: null, signalId: i + 1, quote: '话', at: new Date(ms).toISOString(), eventId: null }));
      const id = proposeTaste(ledger, { domain: 'work', rule: '先跑测试', evidence }, new Date(), zone);
      const view = tasteViews(ledger, zone).find((r) => r.id === id);
      expect(view?.episodes).toBe(new Set(times.map((ms) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(ms))).size);
      expect(view?.status).toBe((view?.episodes ?? 0) >= (view?.need ?? 0) ? 'active' : 'candidate');
      if (view?.status === 'active') active++; else candidate++;
    } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
  }, { runs: 100 });
  expect(Math.min(active, candidate)).toBeGreaterThan(10);
});
