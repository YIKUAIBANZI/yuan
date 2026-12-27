// 专岗每天回头看一眼：什么时候看、先看谁、没话说时不出声。时钟和判断模型都是假的；起了那一轮以后的事在 pulse-follow-http.test.ts。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { startFollow } from '../src/pulse/follow.ts';
import type { PulseRun } from '../src/pulse/pulse.ts';
import { countedSince, lastPulseAt } from '../src/pulse/store.ts';

const TZ = 'Asia/Shanghai';
const iso = (s: string) => new Date(`${s}+08:00`).toISOString();
// 2026-12-02 周三 10:00（上海）
const NOW = '2026-12-02T10:00:00';
const YESTERDAY = '2026-12-01T15:00:00';
const PICK = JSON.stringify({ pick: { about: 'A1', kind: 'unfinished', title: '对账', point: '差额清单还没交' } });

const opened: { stop(): void; ledger: Ledger }[] = [];
afterEach(() => { for (const o of opened.splice(0)) { o.stop(); o.ledger.close(); } });

function rig(start = NOW) {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-follow-')));
  const clock = { ms: Date.parse(iso(start)) };
  const prompts: string[] = [];
  const accepted: { source: string; scheduleName: string; text: string; conv: string }[] = [];
  const answer = { text: PICK };
  const follow = startFollow({
    ledger, dataDir: mkdtempSync(join(tmpdir(), 'yuan-follow-data-')), timezone: TZ, now: () => new Date(clock.ms), tickMs: 2_000_000_000, hub: { publish() {} },
    yuan: { onTurnEnd: () => {}, pulseSoon: (run: PulseRun) => run({ now: new Date(clock.ms), memory: '', complete: async (_system, prompt) => { prompts.push(prompt); return answer.text; } }) },
    accept: (input) => { accepted.push(input); return { event_id: `in-follow-${accepted.length}` }; },
  });
  opened.push({ stop: follow.stop, ledger });
  const db = ledger.db;
  let n = 0;
  /** 主人（或元、同事）在它对话里叫起过一轮；tool 空着就是只聊了天，没动手。 */
  const asked = (bot: string, when: string, o: { source?: string; id?: string; tool?: string | null } = {}) => {
    const k = ++n; const source = o.source ?? 'chat';
    db.prepare("INSERT INTO turns (id,via,source,status,started_at,ended_at,conv) VALUES (?,'web',?,'replied',?,?,?)").run(`turn-${k}`, source, iso(when), iso(when), `cnv-${bot}`);
    db.prepare('INSERT INTO inbound (id,source,body,processed,created_at,conv,turn_id) VALUES (?,?,?,1,?,?,?)')
      .run(o.id ?? `in-${k}`, source, source === 'chat' ? '把账对一下' : JSON.stringify({ text: '把账对一下' }), iso(when), `cnv-${bot}`, `turn-${k}`);
    if (o.tool !== null) db.prepare("INSERT INTO agent_steps (id,turn_id,seq,tool,verb,title,status,detail,started_at) VALUES (?,?,1,?,'跑','对账脚本','done','{}',?)").run(`step-${k}`, `turn-${k}`, o.tool ?? 'bash', iso(when));
  };
  const add = (bot: string, when: string | null = YESTERDAY) => {
    db.prepare("INSERT INTO bots (id,name,role,status,created_at) VALUES (?,?,'管账。','live',?)").run(bot, bot, iso('2026-11-01T09:00:00'));
    db.prepare("INSERT INTO conversations (id,kind,title,position,created_at,bot_id) VALUES (?,'bot',?,1,?,?)").run(`cnv-${bot}`, bot, iso('2026-11-01T09:00:00'), bot);
    if (when) asked(bot, when);
  };
  const ran = (bot: string, when: string, kind: 'follow' | 'idle' = 'follow', o: { outcome?: string; manual?: boolean } = {}) =>
    db.prepare('INSERT INTO pulse_runs (at,kind,title,outcome,manual,bot_id) VALUES (?,?,?,?,?,?)').run(iso(when), kind, '旧事', o.outcome ?? null, o.manual ? 1 : 0, bot);
  const runs = () => db.prepare('SELECT bot_id,kind,title FROM pulse_runs ORDER BY id').all();
  const at = (s: string) => { clock.ms = Date.parse(iso(s)); };
  return { ledger, db, follow, prompts, accepted, answer, add, asked, ran, runs, at };
}
type F = ReturnType<typeof rig>;

it('昨天找过它、今天 10 点：判出一件，在它自己的对话里起一轮；元的「今天几条」和上次时刻不变', async () => {
  const f = rig(); f.add('记账');
  await f.follow.tick();
  expect(f.prompts).toHaveLength(1);
  expect(f.accepted).toMatchObject([{ source: 'schedule', scheduleName: '回头看', conv: 'cnv-记账' }]);
  expect(f.accepted[0]?.text).toContain('差额清单还没交');
  expect(f.runs()).toEqual([{ bot_id: '记账', kind: 'follow', title: '对账' }]);
  expect([countedSince(f.ledger, new Date(0)), lastPulseAt(f.ledger)]).toEqual([0, null]);
});

describe('什么时候看', () => {
  it.each<[string, string, (f: F) => void]>([
    ['晚上 20:59', '2026-12-02T20:59:00', () => {}],
    ['最后一次是元交来的活', NOW, (f) => f.asked('记账', '2026-12-01T16:00:00', { source: 'assign' })],
    ['别的专岗今天只开口 2 次，手点的不算', NOW, (f) => { f.ran('甲', '2026-12-02T10:00:00'); f.ran('乙', '2026-12-02T10:00:00'); f.ran('丙', '2026-12-02T10:00:00', 'follow', { manual: true }); }],
  ])('%s：看', async (_name, now, setup) => {
    const f = rig(now); f.add('记账'); setup(f);
    await f.follow.tick();
    expect(f.accepted).toHaveLength(1);
  });

  it.each<[string, string, string | null, (f: F) => void]>([
    ['开关关着', NOW, YESTERDAY, (f) => f.db.prepare('UPDATE bots SET pulse=0').run()],
    ['早上 9 点', '2026-12-02T09:59:00', YESTERDAY, () => {}],
    ['晚上 21 点', '2026-12-02T21:00:00', YESTERDAY, () => {}],
    ['今天刚聊过', NOW, YESTERDAY, (f) => f.asked('记账', '2026-12-02T09:00:00')],
    ['8 天没找它', NOW, '2026-11-24T09:00:00', () => {}],
    ['只有同事问过它', NOW, null, (f) => f.asked('记账', YESTERDAY, { source: 'assign', id: 'ask:1' })],
    ['今天已经看过一次', NOW, YESTERDAY, (f) => f.ran('记账', '2026-12-02T10:00:00', 'idle')],
    ['说过一次主人没接', NOW, '2026-11-30T15:00:00', (f) => f.ran('记账', YESTERDAY, 'follow', { outcome: 'sent' })],
    ['退役了', NOW, YESTERDAY, (f) => f.db.prepare("UPDATE bots SET status='retired'").run()],
    ['全部专岗今天已开口 3 次', NOW, YESTERDAY, (f) => { for (const b of ['甲', '乙', '丙']) f.ran(b, '2026-12-02T10:00:00'); }],
  ])('%s：不看', async (_name, now, when, setup) => {
    const f = rig(now); f.add('记账', when); setup(f);
    await f.follow.tick();
    expect(f.prompts).toEqual([]);
    expect(f.accepted).toEqual([]);
  });

  it('说过一次以后主人又来找它：当天不插嘴，过一天再看', async () => {
    const f = rig(); f.add('记账', '2026-11-30T15:00:00'); f.ran('记账', YESTERDAY, 'follow', { outcome: 'sent' });
    f.asked('记账', '2026-12-02T09:00:00');
    await f.follow.tick();
    expect(f.accepted).toEqual([]);
    f.at('2026-12-03T10:00:00');
    await f.follow.tick();
    expect(f.accepted).toHaveLength(1);
  });
});

it('几个都符合：一拍一个，最近找过的先看', async () => {
  const f = rig(); f.add('早', '2026-11-29T15:00:00'); f.add('近'); f.add('中', '2026-11-30T15:00:00');
  for (let i = 0; i < 3; i++) await f.follow.tick();
  expect(f.accepted.map((a) => a.conv)).toEqual(['cnv-近', 'cnv-中', 'cnv-早']);
});

it('只聊过天、没做过事：不调模型，今天算看过了', async () => {
  const f = rig(); f.add('记账', null); f.asked('记账', YESTERDAY, { tool: null });
  await f.follow.tick();
  expect(f.prompts).toEqual([]);
  expect(f.accepted).toEqual([]);
  expect(f.runs()).toEqual([{ bot_id: '记账', kind: 'idle', title: null }]);
});

it.each([
  ['模型说没有', '{"pick":null}'],
  ['回的不是 JSON', '今天没什么可说的'],
  ['编号对不上', PICK.replace('A1', 'A9')],
])('%s：不出声，落 idle，当天不再看', async (_name, reply) => {
  const f = rig(); f.add('记账'); f.answer.text = reply;
  await f.follow.tick();
  f.answer.text = PICK; f.at('2026-12-02T15:00:00');
  await f.follow.tick();
  expect(f.prompts).toHaveLength(1);
  expect(f.accepted).toEqual([]);
  expect(f.runs()).toEqual([{ bot_id: '记账', kind: 'idle', title: null }]);
});
