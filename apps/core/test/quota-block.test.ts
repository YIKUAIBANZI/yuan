// 撞过限额的工人什么时候放开：恢复时间到了、之后读到额度回来了、或之后新开的一轮做完了。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { blockedWorkers } from '../src/workers/status.ts';
import { testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 26, h, m)).toISOString();
const HIT = at(8); const NOW = new Date(at(10)); const RESET = new Date(Date.UTC(2026, 11, 29)).toISOString();
const CODEX = "You've hit your usage limit. Upgrade or try again at Dec 30th, 2026 12:55 AM.";
const [CLAUDE_5H, CLAUDE_WEEK] = ["You've hit your 5-hour limit · resets Dec 30 at 3am", "You've hit your weekly limit · resets Dec 30 at 3am"];

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-quota-block-')); const ledger = new Ledger(d);
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const { workers } = testWorkers({ claude: { adapter: 'claude-agent-acp', executable: 'x' }, codex: { adapter: 'codex-acp', executable: 'bundled' },
    agy: { adapter: 'acp', agent: 'antigravity', executable: 'x' }, sub: { adapter: 'yuan-agent', executable: 'bundled', model: 'm' } });
  ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES('t','t','g','ended','{}',?,?)").run(HIT, HIT);
  let n = 0;
  const round = (worker: string, startedAt: string, o: { status?: string; cancel?: string; quota?: string; quotaAt?: string; model?: string } = {}) => {
    const id = `a${++n}`;
    ledger.db.prepare("INSERT INTO assignments(id,ticket_id,worker,node_id,status,started_at,cancel_kind) VALUES(?,'t',?,'mac',?,?,?)").run(id, worker, o.status ?? 'completed', startedAt, o.cancel ?? null);
    if (o.model) ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'init_verified',?,?)").run(id, JSON.stringify({ model: o.model }), startedAt);
    if (o.quota) ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'worker_quota',?,?)").run(id, JSON.stringify({ raw: o.quota, reset_text: /(?:at|resets) (Dec .+?)\.?$/.exec(o.quota)?.[1] ?? null, message: 'm' }), o.quotaAt ?? HIT);
  };
  const read = (who: string, window: string, windowMins: number, usedPct: number, when: string, resetsAt: string | null = RESET) => quotaSample(ledger, { who, window, windowMins, usedPct, resetsAt, at: when });
  const blocked = (now = NOW, model?: string) => [...blockedWorkers(ledger, workers, now, model).keys()];
  // 主人在模型页给这一家挑的型号。
  const pick = (brain: string, model: string) => { ledger.db.prepare('INSERT OR REPLACE INTO brain_picks(brain,model,effort,updated_at) VALUES(?,?,NULL,?)').run(brain, model, HIT); };
  const until = (worker: string) => blockedWorkers(ledger, workers, NOW).get(worker)?.toISOString();
  return { ledger, round, read, blocked, until, pick };
}

it('Codex：5 小时和每周都有之后的读数、都不是 0% 才放开；事件还留着', () => {
  const f = fixture(); f.round('codex', at(7), { quota: CODEX });
  expect(f.blocked()).toEqual(['codex']);
  f.read('brain:codex', 'primary', 300, 0, at(9));
  f.read('brain:codex', 'secondary', 10080, 40, at(7, 59));
  expect(f.blocked()).toEqual(['codex']);
  f.read('brain:codex', 'secondary', 10080, 0, at(9));
  expect(f.blocked()).toEqual([]);
  expect(f.ledger.db.prepare("SELECT COUNT(*) n FROM worker_events WHERE kind='worker_quota'").get()).toEqual({ n: 1 });
});

it('没有读数、读数不比事件新、或关键窗口还是 0%，都照旧挡着', () => {
  const none = fixture(); none.round('codex', at(7), { quota: CODEX });
  expect(none.blocked()).toEqual(['codex']);
  const same = fixture(); same.round('codex', at(7), { quota: CODEX });
  same.read('brain:codex', 'primary', 300, 0, HIT); same.read('brain:codex', 'secondary', 10080, 0, HIT);
  expect(same.blocked()).toEqual(['codex']);
  const empty = fixture(); empty.round('codex', at(7), { quota: CODEX });
  empty.read('brain:codex', 'primary', 300, 0, at(9)); empty.read('brain:codex', 'secondary', 10080, 100, at(9));
  expect(empty.blocked()).toEqual(['codex']);
});

it('Claude 说了是哪个窗口：只要求那个窗口有新读数，别的窗口是 0% 仍然挡着', () => {
  const f = fixture(); f.round('claude', at(7), { quota: CLAUDE_5H });
  f.read('brain:claude', 'seven_day', 10080, 30, at(9));
  expect(f.blocked()).toEqual(['claude']);
  f.read('claude', 'five_hour', 300, 1, at(9));
  // 按型号的那条周额度平时不带，只有旧读数，和撞的 5 小时无关。
  f.read('brain:claude', 'seven_day_overage_included', 10080, 60, at(6));
  expect(f.blocked()).toEqual([]);
  f.read('brain:claude', 'seven_day_opus', 10080, 100, at(9));
  expect(f.blocked()).toEqual(['claude']);
  const week = fixture(); week.round('claude', at(7), { quota: CLAUDE_WEEK });
  week.read('brain:claude', 'five_hour', 300, 0, at(9));
  expect(week.blocked()).toEqual(['claude']);
});

it('一家两组模型：一组满额、另一组 0%，不放开；别家的满额也不算', () => {
  const f = fixture(); f.round('agy', at(7), { quota: CODEX }); f.round('codex', at(7), { quota: CODEX }); f.round('sub', at(7), { quota: CODEX });
  f.read('brain:antigravity', 'Gemini Models/10080', 10080, 0, at(9));
  f.read('brain:antigravity', 'Claude and GPT models/10080', 10080, 100, at(9));
  expect(f.blocked().sort()).toEqual(['agy', 'codex', 'sub']);
  f.read('brain:antigravity', 'Claude and GPT models/10080', 10080, 20, at(9, 30));
  expect(f.blocked().sort()).toEqual(['codex', 'sub']);
});

it('之后新开的一轮正常做完就放开；失败的、被补充打断的、事件之前就开工的、又撞限额的都不算', () => {
  const f = fixture(); f.round('codex', at(7), { quota: CODEX });
  f.round('codex', at(7, 30));
  f.round('codex', at(9), { status: 'failed' });
  f.round('codex', at(9), { cancel: 'steer' });
  f.round('claude', at(9));
  expect(f.blocked()).toEqual(['codex']);
  f.round('codex', at(9));
  expect(f.blocked()).toEqual([]);
  f.round('codex', at(9, 30), { quota: CODEX, quotaAt: at(9, 40) });
  expect(f.blocked()).toEqual(['codex']);
});

const FABLE = "You've hit your Fable limit · resets Dec 30 at 3am. Switch to another model to continue.";
const THIRD = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 98h13m12s.';
it('只是一个型号用完：这次还用它就挡到恢复，换个型号不挡；账号读数和别的型号做成了都放不开它', () => {
  const f = fixture(); f.round('claude', at(7), { quota: FABLE, model: 'claude-fable-5-2' });
  expect(f.blocked()).toEqual(['claude']);
  expect(f.blocked(NOW, 'opus')).toEqual([]);
  f.pick('claude', 'opus');
  expect(f.blocked()).toEqual([]);
  f.pick('claude', 'fable');
  f.read('brain:claude', 'five_hour', 300, 5, at(9));
  f.round('claude', at(9), { model: 'claude-opus-5-6' });
  expect(f.blocked()).toEqual(['claude']);
  f.round('claude', at(9, 30), { model: 'claude-fable-5-2' });
  expect(f.blocked()).toEqual([]);
});

it('派工点名的那个型号用完，不连累跟账号默认的活', () => {
  const f = fixture(); f.ledger.db.prepare("UPDATE tickets SET mandate='{\"model\":\"fable\"}'").run();
  f.round('claude', at(7), { quota: FABLE, model: 'claude-fable-5-2' });
  expect(f.blocked()).toEqual([]);
  expect(f.blocked(NOW, 'fable')).toEqual(['claude']);
});

it('余额用完不挡；前面整个账号的限额不被后来单个型号的盖住', () => {
  const money = fixture(); money.round('sub', at(7), { quota: '402 Insufficient Balance' });
  expect(money.blocked()).toEqual([]);
  const both = fixture(); both.round('claude', at(6), { quota: CLAUDE_WEEK }); both.round('claude', at(7), { quota: FABLE, model: 'claude-fable-5-2' });
  expect(both.blocked(NOW, 'opus')).toEqual(['claude']);
});

it('Antigravity 说换 Gemini：这次用 Gemini 不挡，用 Claude、GPT 或没挑型号都挡', () => {
  const f = fixture(); f.round('agy', at(7), { quota: THIRD, model: 'claude-sonnet' });
  expect(f.blocked(NOW, 'gemini-4-neon')).toEqual([]);
  expect(f.blocked(NOW, 'gpt-oss')).toEqual(['agy']);
  expect(f.blocked()).toEqual(['agy']);
});

it('没撞过限额，读数到 99% 就算挡住，98% 不算', () => {
  const f = fixture(); f.read('brain:codex', 'primary', 300, 98, at(9));
  expect(f.blocked()).toEqual([]);
  f.read('brain:codex', 'primary', 300, 99, at(9, 30));
  expect(f.blocked()).toEqual(['codex']);
  expect(f.until('codex')).toBe(RESET);
});

it('读数用完但过了重置时间，不算挡住', () => {
  const f = fixture(); f.read('brain:codex', 'primary', 300, 100, at(8), at(9));
  expect(f.blocked(new Date(at(8, 30)))).toEqual(['codex']);
  expect(f.blocked()).toEqual([]);
});

it('只管某个型号的周窗口用完，不挡整个工人', () => {
  const f = fixture(); f.read('brain:claude', 'seven_day_opus', 10080, 100, at(9));
  expect(f.blocked()).toEqual([]);
  f.read('brain:claude', 'five_hour', 300, 100, at(9));
  expect(f.blocked()).toEqual(['claude']);
});

it('Antigravity 两组额度：只看这次的型号那一组；没挑型号分不清，有一组用完就挡', () => {
  const f = fixture();
  f.read('brain:antigravity', 'Gemini Models/300', 300, 100, at(9), at(12));
  f.read('brain:antigravity', 'Claude and GPT models/10080', 10080, 40, at(9));
  expect(f.blocked()).toEqual(['agy']);
  expect(f.until('agy')).toBe(at(12));
  f.pick('antigravity', 'claude-sonnet');
  expect(f.blocked()).toEqual([]);
  f.pick('antigravity', 'gemini-4-neon');
  expect(f.blocked()).toEqual(['agy']);
  expect(f.blocked(new Date(at(12, 1)))).toEqual([]);
});

it('读数用完之后这个工人又做成过一轮，就放开', () => {
  const f = fixture(); f.read('brain:codex', 'primary', 300, 100, at(9));
  f.round('codex', at(8));
  expect(f.blocked()).toEqual(['codex']);
  f.round('codex', at(9, 30));
  expect(f.blocked()).toEqual([]);
});
