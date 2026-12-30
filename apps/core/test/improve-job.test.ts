// 夜里照纠正改技能：一件事用过后被纠正就改；元学的直接换上、能撤；主人写的只提议，批了才换。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { setNote } from '../src/activities/note.ts';
import { recordSkillVersion, skillsOverview } from '../src/agent/skills.ts';
import { settleLearned } from '../src/dream/learned.ts';
import { signal } from '../src/feedback/index.ts';
import { findTargets, improveJob, syncImprovePrompt } from '../src/rsi/index.ts';
import { saveRun } from '../src/dream/runs.ts';
import { history } from '../src/versions/index.ts';
import { rollbackArtifact } from '../src/versions/rollback.ts';
import { memoryFixture } from './memory-fixture.ts';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const NEW_BODY = '先问清范围，再查数据，最后写结论';

function setup() {
  const f = memoryFixture(); syncImprovePrompt(f.ledger);
  const file = (name: string) => join(f.dataDir, 'skills', name, 'SKILL.md');
  const live = (name: string, mine = true) => {
    mkdirSync(join(f.dataDir, 'skills', name), { recursive: true });
    writeFileSync(file(name), `---\nname: ${name}\ndescription: 说明\n${mine ? 'author: yuan\n' : ''}---\n旧步骤\n`);
    recordSkillVersion(f.ledger, f.dataDir, name, mine ? 'yuan' : 'owner', '测试');
    f.ledger.db.prepare('UPDATE versions SET created_at=? WHERE artifact=?').run(ago(20), `skill:${name}`);
  };
  const event = (name: string, kind: string, at: string, turnId?: string) =>
    f.ledger.db.prepare('INSERT INTO skill_events (id,name,kind,turn_id,at) VALUES (?,?,?,?,?)').run(randomUUID(), name, kind, turnId ?? null, at);
  // 技能在一件事里被用了；信号在使用之后（defaults）或之前。
  // 技能在一件事里被用了：开头那句在使用之前；signalDay 不是 null 时，之后主人又说了一句，并带一个信号（kind）。
  const used = (name: string, ep: string, useDay: number, signalDay: number | null = useDay - 1, kind = 'correct') => {
    f.ledger.db.prepare('INSERT OR IGNORE INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run(ep, '一件事', 'open', ago(30), 'in-1');
    const say = (text: string, daysAgo: number) => {
      const u = f.writer.user(text, 'thr-main'); f.ledger.recordUser(u);
      f.ledger.db.prepare('UPDATE inbound SET episode_id=?, created_at=? WHERE id=?').run(ep, ago(daysAgo), u.event_id);
      return u;
    };
    const u = say(`请帮我做 ${ep}`, useDay + 0.5);
    event(name, 'used', ago(useDay), u.event_id);
    if (signalDay !== null) {
      if (kind === 'correct') say('不对，先问范围', signalDay - 0.1);
      signal(f.ledger, { episodeId: ep, targetKind: 'reply', targetId: `r-${ep}-${useDay}`, signal: kind as 'correct', detail: '不是这样', at: ago(signalDay) });
    }
    return u.event_id;
  };
  const bad = (name = '周报', mine = true) => { live(name, mine); used(name, 'ep-1', 10); };
  const run = () => improveJob({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal });
  const answer = (o: object, ...basis: ('owner' | 'did' | 'note' | 'none')[]) => {
    f.fake.plan.push({ text: JSON.stringify(o) });
    if (basis.length) f.fake.plan.push({ text: JSON.stringify({ lines: basis.map((b, i) => ({ n: String(i + 1), basis: b })) }) });
  };
  const learned = (kind: string) => f.ledger.db.prepare('SELECT id,version,line,action,settled_as FROM learned WHERE kind=? ORDER BY id').all(kind) as { id: number; version: number; line: string; action: string | null; settled_as: string | null }[];
  const settle = (id: number, as: 'approve' | 'reject' | 'undo') => settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, as);
  const versions = (name = '周报') => history(f.ledger, `skill:${name}`);
  // 夜里跑完记一笔，下一晚从这里接着看。
  const night = async () => {
    const startedAt = new Date().toISOString();
    const result = await run();
    saveRun(f.ledger, { job: 'improve', day: '2026-12-01', startedAt, endedAt: new Date().toISOString(), result });
    return result;
  };
  return { f, file, live, event, used, bad, run, night, answer, learned, settle, versions };
}

it('一个技能用过一次、之后被纠正，就出一个改进目标，带那件事和使用的时间', () => {
  const { f, bad } = setup(); bad();
  expect(findTargets(f.ledger, f.dataDir)).toMatchObject([{ name: '周报', mine: true, cases: [{ episode: 'ep-1' }] }]);
});

it('主人写的技能也出目标，只是 mine 是 false', () => {
  const { f, bad } = setup(); bad('周报', false);
  expect(findTargets(f.ledger, f.dataDir)).toMatchObject([{ name: '周报', mine: false }]);
});

it('用完之后主人一句话没说、只点了 👎：不算目标，不调模型', async () => {
  const { f, live, used, run } = setup(); live('周报');
  used('周报', 'ep-1', 10, 9, 'reject');
  expect(findTargets(f.ledger, f.dataDir)).toEqual([]);
  expect((await run()).status).toBe('noop');
  expect(f.fake.requests).toHaveLength(0);
});

it('纠正发生在使用之前的不算', () => {
  const { f, live, used } = setup(); live('周报');
  used('周报', 'ep-1', 10, 11);
  expect(findTargets(f.ledger, f.dataDir)).toEqual([]);
});

it('内置技能不出目标', () => {
  const { f, bad, used } = setup(); bad('别的');
  used('multi-step-dispatch', 'ep-b', 10);
  expect(findTargets(f.ledger, f.dataDir).map((t) => t.name)).toEqual(['别的']);
});

it('只看上次之后的不满意：编号和时间都看过的不再出', () => {
  const { f, bad } = setup(); bad();
  const { id } = f.ledger.db.prepare('SELECT MAX(id) AS id FROM feedback').get() as { id: number };
  expect(findTargets(f.ledger, f.dataDir, () => ({ id, at: ago(0) }))).toEqual([]);
  expect(findTargets(f.ledger, f.dataDir, () => ({ id: id - 1, at: ago(0) }))).toHaveLength(1);
  expect(findTargets(f.ledger, f.dataDir, () => ({ id, at: ago(12) }))).toHaveLength(1);
});

it('纠正记的是上次跑之前的时间、但上次跑完才记下：照样改', async () => {
  const { f, live, used, night, answer, learned } = setup(); live('周报');
  used('周报', 'ep-1', 10, null);
  await night();
  // 口味那一步补记时，at 写的是主人说话那一刻。
  const u = f.writer.user('不对，先问范围', 'thr-main'); f.ledger.recordUser(u);
  f.ledger.db.prepare('UPDATE inbound SET episode_id=?, created_at=? WHERE id=?').run('ep-1', ago(9), u.event_id);
  signal(f.ledger, { episodeId: 'ep-1', targetKind: 'reply', targetId: u.event_id, signal: 'correct', detail: '先问范围', at: ago(9) });
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  expect((await night()).changes).toBe(1);
  expect(learned('skill_revised')).toHaveLength(1);
});

it('主人没说话、只写了批注：照样改，批注原话进提示词和审查', async () => {
  const { f, file, live, used, run, answer } = setup(); live('周报');
  const turnId = used('周报', 'ep-1', 10, null);
  setNote(f.ledger, turnId, '开头要先问清是哪一周');
  answer({ diagnosis: '没先问哪一周', body: NEW_BODY }, 'owner');
  expect((await run()).changes).toBe(1);
  expect(readFileSync(file('周报'), 'utf8')).toContain(NEW_BODY);
  expect(f.fake.requests[0]?.body).toContain('其中照技能做完之后说的：开头要先问清是哪一周');
  expect(f.fake.requests[1]?.body).toContain('开头要先问清是哪一周');
});

it('批注看过没改，主人又改写了它：第二晚再看', async () => {
  const { f, live, used, night, answer } = setup(); live('周报');
  const turnId = used('周报', 'ep-1', 10, null);
  const noteId = () => (f.ledger.db.prepare("SELECT id FROM feedback WHERE signal='correct'").get() as { id: number }).id;
  setNote(f.ledger, turnId, '不太对');
  const first = noteId();
  answer({ skip: true });
  await night();
  setNote(f.ledger, turnId, '开头要先问清是哪一周');
  // 改写是删了重记：看过的编号不再发第二次。
  expect(noteId()).toBeGreaterThan(first);
  answer({ diagnosis: '没先问哪一周', body: NEW_BODY }, 'owner');
  expect((await night()).changes).toBe(1);
});

it('一晚超过三个技能被纠正：全都改', async () => {
  const { live, used, run, answer, learned } = setup();
  const all = ['周报', '月报', '日报', '年报'];
  for (const [i, name] of all.entries()) {
    live(name); used(name, `ep-${i}`, 10);
    answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  }
  expect((await run()).changes).toBe(4);
  expect(learned('skill_revised').map((l) => l.line).sort()).toEqual(all.map((n) => `改了技能「${n}」：没先问范围`).sort());
});

it('升级前的那次记录没有编号：从头看，之前漏掉的纠正补上', async () => {
  const { f, bad, run, answer } = setup(); bad();
  saveRun(f.ledger, { job: 'improve', day: '2026-12-01', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), result: { status: 'noop', changes: 0, lines: [] } });
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  expect((await run()).changes).toBe(1);
});

it('元学的技能被纠正：直接换上新正文，多一版 rsi 的 live，学到的多一行能撤的 skill_revised', async () => {
  const { file, bad, run, answer, learned, versions } = setup(); bad();
  answer({ diagnosis: '每次都没先问范围', body: NEW_BODY }, 'owner');
  const r = await run();
  expect(r).toMatchObject({ status: 'ok', changes: 1, lines: ['改了技能「周报」：每次都没先问范围'] });
  expect(versions().map((v) => [v.version, v.author, v.state])).toEqual([[2, 'rsi', 'live'], [1, 'yuan', 'retired']]);
  const text = readFileSync(file('周报'), 'utf8');
  expect(text).toContain(NEW_BODY);
  expect(text).toContain('author: yuan');
  expect(learned('skill_revised')).toMatchObject([{ version: 2, action: 'undo', settled_as: null }]);
  expect(learned('skill_revise')).toEqual([]);
});

it('诊断多行也压成一行，超过 120 字截断', async () => {
  const { bad, run, answer, learned } = setup(); bad();
  answer({ diagnosis: `第一行\n第二行${'长'.repeat(200)}`, body: NEW_BODY }, 'owner');
  await run();
  const line = learned('skill_revised')[0]?.line ?? '';
  expect(line.startsWith('改了技能「周报」：第一行 第二行')).toBe(true);
  expect(line).not.toContain('\n');
  expect([...line.slice('改了技能「周报」：'.length)]).toHaveLength(120);
});

it('撤掉元改的那次：SKILL.md 换回旧正文', async () => {
  const { f, file, bad, run, answer, learned, settle } = setup(); bad();
  const before = readFileSync(file('周报'), 'utf8');
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  await run();
  expect(settle(learned('skill_revised')[0]?.id as number, 'undo')).toEqual({ ok: true });
  expect(readFileSync(file('周报'), 'utf8')).toBe(before);
  expect(f.ledger.db.prepare("SELECT settled_as FROM learned WHERE kind='skill_revised'").get()).toEqual({ settled_as: 'undo' });
});

it('主人写的技能被纠正：只提议，SKILL.md 没变，学到的多一行要批的 skill_revise', async () => {
  const { file, bad, run, answer, learned, versions } = setup(); bad('周报', false);
  const before = readFileSync(file('周报'), 'utf8');
  answer({ diagnosis: '每次都没先问范围', body: NEW_BODY }, 'owner');
  const r = await run();
  expect(r).toMatchObject({ status: 'ok', changes: 1, lines: ['想改技能「周报」：每次都没先问范围'] });
  expect(versions().map((v) => [v.version, v.author, v.state])).toEqual([[2, 'rsi', 'proposed'], [1, 'owner', 'live']]);
  expect(readFileSync(file('周报'), 'utf8')).toBe(before);
  expect(learned('skill_revise')).toMatchObject([{ version: 2, action: 'approve', settled_as: null }]);
});

it('提议出现在技能总览的 proposals 里，带改前改后全文', async () => {
  const { f, bad, run, answer } = setup(); bad('周报', false);
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  await run();
  const [p] = skillsOverview(f.dataDir, f.ledger).proposals;
  expect(p).toMatchObject({ kind: 'revise', name: '周报' });
  expect(p?.before).toContain('旧步骤');
  expect(p?.after).toContain(NEW_BODY);
});

it('批了提议：SKILL.md 换成新的，新版 live、旧版 retired；之后还能退回旧版', async () => {
  const { f, file, bad, run, answer, learned, versions, settle } = setup(); bad('周报', false);
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  await run();
  expect(settle(learned('skill_revise')[0]?.id as number, 'approve')).toEqual({ ok: true });
  expect(readFileSync(file('周报'), 'utf8')).toContain(NEW_BODY);
  expect(versions().map((v) => [v.version, v.state])).toEqual([[2, 'live'], [1, 'retired']]);
  expect(learned('skill_revise')[0]?.settled_as).toBe('approve');
  rollbackArtifact(f.ledger, f.dataDir, 'skill:周报', 1);
  expect(readFileSync(file('周报'), 'utf8')).toContain('旧步骤');
});

it('拒了提议：SKILL.md 没变，那一版 retired，反馈多一行 proposal 的 reject', async () => {
  const { f, file, bad, run, answer, learned, versions, settle } = setup(); bad('周报', false);
  const before = readFileSync(file('周报'), 'utf8');
  answer({ diagnosis: '没先问范围', body: NEW_BODY }, 'owner');
  await run();
  settle(learned('skill_revise')[0]?.id as number, 'reject');
  expect(readFileSync(file('周报'), 'utf8')).toBe(before);
  expect(versions().map((v) => [v.version, v.state])).toEqual([[2, 'retired'], [1, 'live']]);
  expect(f.ledger.db.prepare("SELECT target_id,signal FROM feedback WHERE target_kind='proposal'").all()).toEqual([{ target_id: 'skill:周报@2', signal: 'reject' }]);
});

it('已经挂着一个没了结的提议，不再提第二个，也不调模型', async () => {
  const { f, bad, run, answer, learned } = setup(); bad('周报', false);
  answer({ diagnosis: '第一个', body: NEW_BODY }, 'owner');
  await run();
  const asked = f.fake.requests.length;
  expect((await run()).status).toBe('noop');
  expect(learned('skill_revise')).toHaveLength(1);
  expect(f.fake.requests).toHaveLength(asked);
});

it('模型回 skip：什么都不改', async () => {
  const { bad, run, answer, learned, versions } = setup(); bad();
  answer({ skip: true });
  expect((await run()).status).toBe('noop');
  expect(versions()).toHaveLength(1);
  expect(learned('skill_revised')).toEqual([]);
});

it('改出来的新行没来历：不改', async () => {
  const { file, bad, run, answer, learned, versions } = setup(); bad();
  const before = readFileSync(file('周报'), 'utf8');
  answer({ diagnosis: '想改', body: '做完顺手发给小王' }, 'none');
  expect((await run()).status).toBe('noop');
  expect(versions()).toHaveLength(1);
  expect(readFileSync(file('周报'), 'utf8')).toBe(before);
  expect(learned('skill_revised')).toEqual([]);
});

it('看过没改的那批信号，第二晚不再调模型；出了新的不满意才再看', async () => {
  const { f, bad, used, run, night, answer } = setup(); bad();
  answer({ skip: true });
  await night();
  const asked = f.fake.requests.length;
  await run();
  expect(f.fake.requests).toHaveLength(asked);
  used('周报', 'ep-2', -1, -2);
  answer({ skip: true });
  await run();
  expect(f.fake.requests).toHaveLength(asked + 1);
});

function archiveRow(s: ReturnType<typeof setup>) {
  s.live('周报');
  return Number(s.f.ledger.db.prepare("INSERT INTO learned (kind,artifact,line,action,at) VALUES ('skill_archive','skill:周报','「周报」90 天没用过，要不要归档','approve',?)").run(ago(0)).lastInsertRowid);
}

it('批了归档提议：技能进 .archive，不再在技能里', () => {
  const s = setup(); const id = archiveRow(s);
  expect(s.settle(id, 'approve')).toEqual({ ok: true });
  expect(existsSync(s.file('周报'))).toBe(false);
  expect(readdirSync(join(s.f.dataDir, 'skills', '.archive')).some((n) => n.startsWith('周报'))).toBe(true);
  expect(s.learned('skill_archive')[0]?.settled_as).toBe('approve');
});

it('拒了归档提议：技能还在，那一行了结', () => {
  const s = setup(); const id = archiveRow(s);
  expect(s.settle(id, 'reject')).toEqual({ ok: true });
  expect(existsSync(s.file('周报'))).toBe(true);
  expect(s.learned('skill_archive')[0]?.settled_as).toBe('reject');
});
