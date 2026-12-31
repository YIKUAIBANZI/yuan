import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setNote } from '../../src/activities/note.ts';
import { recordSkillVersion } from '../../src/agent/skills.ts';
import { settleLearned } from '../../src/dream/learned.ts';
import { saveRun } from '../../src/dream/runs.ts';
import { signal } from '../../src/feedback/index.ts';
import { findTargets, improveJob, syncImprovePrompt } from '../../src/rsi/index.ts';
import { propose } from '../../src/versions/index.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const DAY = 86_400_000;
const t0 = Date.parse('2026-12-01T00:00:00Z');
let clock = t0;
// 批注和落账用的是当下时间：时钟由测试拨。
beforeEach(() => { clock = t0; vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 60_000) => { vi.setSystemTime(clock += ms); return new Date(clock).toISOString(); };
const iso = (ms: number) => new Date(ms).toISOString();

function setup() {
  const f = memoryFixture(); syncImprovePrompt(f.ledger);
  const live = (name: string, mine = true) => {
    mkdirSync(join(f.dataDir, 'skills', name), { recursive: true });
    writeFileSync(join(f.dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n${mine ? 'author: yuan\n' : ''}---\n旧步骤\n`);
    recordSkillVersion(f.ledger, f.dataDir, name, mine ? 'yuan' : 'owner', '测试');
    f.ledger.db.prepare('UPDATE versions SET created_at=? WHERE artifact=?').run(iso(t0 - 20 * DAY), `skill:${name}`);
  };
  const say = (text: string, ep: string, at: number) => {
    const u = f.writer.user(text, 'thr-main'); f.ledger.recordUser(u);
    f.ledger.db.prepare('UPDATE inbound SET episode_id=?, created_at=? WHERE id=?').run(ep, iso(at), u.event_id);
    return u.event_id;
  };
  const used = (name: string, ep: string, after = true) => {
    f.ledger.db.prepare("INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,'一件事','open',?,'in-1')").run(ep, iso(t0 - 30 * DAY));
    const turn = say('帮我做', ep, t0 - 11 * DAY);
    f.ledger.db.prepare("INSERT INTO skill_events (id,name,kind,turn_id,at) VALUES (?,?,'used',?,?)").run(randomUUID(), name, turn, iso(t0 - 10 * DAY));
    if (after) say('不对，先问范围', ep, t0 - 9 * DAY);
    return turn;
  };
  const ctx = { ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal };
  /** 跑一晚，返回这一晚被拿去改的技能。 */
  const night = async (names: readonly string[], answer: object = { skip: true }) => {
    const startedAt = tick();
    const from = f.fake.requests.length;
    f.fake.plan.length = 0;
    for (let i = 0; i < names.length; i++) f.fake.plan.push({ text: JSON.stringify(answer) });
    const result = await improveJob(ctx);
    saveRun(f.ledger, { job: 'improve', day: '2026-12-01', startedAt, endedAt: tick(), result });
    const bodies = f.fake.requests.slice(from).map((r) => r.body);
    return names.filter((n) => bodies.some((b) => b.includes(`name: ${n}\\n`)));
  };
  const rolledBack = async (run: () => Promise<void> | void) => {
    f.ledger.db.exec('SAVEPOINT one');
    try { await run(); } finally { f.ledger.db.exec('ROLLBACK TO one'); f.ledger.db.exec('RELEASE one'); }
  };
  return { ...f, live, used, night, rolledBack };
}

const NAMES = ['周报', '月报', '日报'] as const;

test('任意纠正、补记、改批注和跑夜班的先后：每条纠正恰好在下一晚处理一次', async () => {
  const f = setup();
  const turns = NAMES.map((name, i) => { f.live(name); return f.used(name, `ep-${i}`); });
  const gen = (d: Draw) => d.list(() => ({ op: d.pick(['correct', 'late', 'note', 'night', 'night'] as const), skill: d.int(0, 2), back: d.int(1, 6 * 24 * 60) }), 2, 9);
  let late = 0; let rewritten = 0; let processed = 0; let idle = 0;
  await forAll(gen, (steps) => f.rolledBack(async () => {
    const pending = new Set<string>(); const noted = new Set<number>(); let nights = 0;
    for (const [i, s] of [...steps, { op: 'night' as const, skill: 0, back: 1 }].entries()) {
      const name = NAMES[s.skill] as string;
      const now = tick();
      if (s.op === 'correct' || s.op === 'late') {
        // 口味那一步补记的纠正，时间是主人说话那一刻，会早于已经跑过的夜班。
        const at = s.op === 'late' ? iso(clock - s.back * 60_000) : now;
        if (s.op === 'late' && nights) late++;
        signal(f.ledger, { episodeId: `ep-${s.skill}`, targetKind: 'reply', targetId: `r${i}`, signal: 'restate', at });
        pending.add(name);
      } else if (s.op === 'note') {
        if (noted.has(s.skill)) rewritten++;
        noted.add(s.skill);
        setNote(f.ledger, turns[s.skill] as string, `批注${i}`);
        pending.add(name);
      } else {
        const got = await f.night(NAMES);
        expect(got.sort()).toEqual([...pending].sort());
        processed += got.length; if (nights && !got.length) idle++;
        nights++; pending.clear();
      }
    }
  }), { runs: 40 });
  expect(late).toBeGreaterThan(8);
  expect(rewritten).toBeGreaterThan(3);
  expect(processed).toBeGreaterThan(40);
  expect(idle).toBeGreaterThan(8);
});

test('撤掉批注以后补记的旧时间纠正，也会在下一晚处理（写批注→跑夜班→清批注→补记→跑夜班）', async () => {
  const f = setup(); f.live('周报');
  const turn = f.used('周报', 'ep-1');
  tick(); setNote(f.ledger, turn, '不太对');
  expect(await f.night(['周报'])).toEqual(['周报']);
  tick(); setNote(f.ledger, turn, '');
  signal(f.ledger, { episodeId: 'ep-1', targetKind: 'reply', targetId: 'r', signal: 'restate', at: iso(t0 - 8 * DAY) });
  expect(await f.night(['周报'])).toEqual(['周报']);
});

test('主人写的技能有一条提议没批时来的纠正，批掉提议后下一晚还会处理', async () => {
  const f = setup(); f.live('周报', false); f.used('周报', 'ep-1');
  const correct = (id: string) => signal(f.ledger, { episodeId: 'ep-1', targetKind: 'reply', targetId: id, signal: 'restate', at: tick() });
  correct('r1');
  f.fake.plan.length = 0;
  // 提议是另一版，不是在用的那版：拒了作废的是它。
  const version = propose(f.ledger, { artifact: 'skill:周报', body: '新步骤', author: 'rsi', reason: '想改' });
  f.ledger.db.prepare("INSERT INTO learned (kind,artifact,version,line,action,at) VALUES ('skill_revise','skill:周报',?,'想改','approve',?)").run(version, tick());
  correct('r2');
  expect(await f.night(['周报'])).toEqual([]);
  const { id } = f.ledger.db.prepare("SELECT id FROM learned WHERE kind='skill_revise'").get() as { id: number };
  expect(settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, 'reject')).toEqual({ ok: true });
  expect(await f.night(['周报'])).toEqual(['周报']);
});

const SIGNALS = ['none', 'reject', 'correct', 'quoted', 'restate', 'reopen', 'edit'] as const;

test('用过后被纠正的技能：有批注或事后说过话就进改进目标，只点了按钮的不进', async () => {
  const f = setup(); f.live('周报');
  let yes = 0; let noteOnly = 0;
  const cases = [...product(SIGNALS, [false, true], [false, true])];
  const n = everyOne(cases.keys(), (i) => {
    const [kind, note, said] = cases[i] as (typeof cases)[number];
    f.ledger.db.exec('SAVEPOINT one');
    try {
      const turn = f.used('周报', 'ep-1', said);
      tick();
      if (kind !== 'none') signal(f.ledger, { episodeId: 'ep-1', targetKind: 'skill', targetId: 'x', signal: kind === 'quoted' ? 'correct' : kind, ...(kind === 'quoted' && { detail: '不是这样' }) });
      if (note) setNote(f.ledger, turn, '开头先问哪一周');
      const want = (kind !== 'none' || note) && (note || kind === 'quoted' || said);
      expect(findTargets(f.ledger, f.dataDir).map((t) => t.name)).toEqual(want ? ['周报'] : []);
      if (want) yes++;
      if (want && note && !said) noteOnly++;
    } finally { f.ledger.db.exec('ROLLBACK TO one'); f.ledger.db.exec('RELEASE one'); }
  });
  expect(n).toBe(28);
  expect(yes).toBeGreaterThan(14);
  expect(noteOnly).toBe(7);
});

test('一晚有多少个技能被纠正就看多少个，下一晚不重复', async () => {
  const f = setup();
  const names = Array.from({ length: 12 }, (_, i) => `技能${i}号`);
  let looked = 0;
  for (let count = 0; count <= names.length; count++) {
    await f.rolledBack(async () => {
      const some = names.slice(0, count);
      for (const [i, name] of names.entries()) {
        f.live(name); f.used(name, `ep-${count}-${i}`);
        if (i < count) signal(f.ledger, { episodeId: `ep-${count}-${i}`, targetKind: 'reply', targetId: `r${i}`, signal: 'restate', at: tick() });
      }
      expect((await f.night(names)).sort()).toEqual([...some].sort());
      expect(await f.night(names)).toEqual([]);
      looked += count;
    });
  }
  expect(looked).toBe(78);
});
