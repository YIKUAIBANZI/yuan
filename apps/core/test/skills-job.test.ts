// 技能成长：活一收下就起草（draftSkills）、夜里补看（skillsJob）、试用转正、试用被纠正、久不用的提议归档。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { archiveLiveSkill, recordSkillVersion } from '../src/agent/skills.ts';
import { draftSkills, skillsJob, syncSkillCandidatesPrompt } from '../src/agent/skill-growth.ts';
import { insertBot, getBot } from '../src/bots/store.ts';
import { settleLearned } from '../src/dream/learned.ts';
import { saveRun } from '../src/dream/runs.ts';
import { signal } from '../src/feedback/index.ts';
import { memoryFixture } from './memory-fixture.ts';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

function setup() {
  const f = memoryFixture(); syncSkillCandidatesPrompt(f.ledger);
  const ctx = () => ({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal });
  const run = () => skillsJob(ctx());
  const draft = () => draftSkills(ctx());
  const put = (name: string, author?: 'yuan') => {
    mkdirSync(join(f.dataDir, 'skills', name), { recursive: true });
    writeFileSync(join(f.dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n${author ? `author: ${author}\n` : ''}---\n步骤一\n`);
  };
  // 放一个技能并记上线：版本和 live 事件都落在 daysAgo 天前。
  const live = (name: string, author: 'yuan' | undefined, daysAgo: number) => {
    put(name, author); recordSkillVersion(f.ledger, f.dataDir, name, author ? 'yuan' : 'owner', '测试');
    f.ledger.db.prepare('UPDATE versions SET created_at=? WHERE artifact=?').run(ago(daysAgo), `skill:${name}`);
    event(name, 'live', ago(daysAgo));
  };
  const event = (name: string, kind: string, at: string, turnId?: string) =>
    f.ledger.db.prepare('INSERT INTO skill_events (id,name,kind,turn_id,at) VALUES (?,?,?,?,?)').run(randomUUID(), name, kind, turnId ?? null, at);
  // says：主人在这件事里说了几句。
  const episode = (id: string, closedDaysAgo: number, lane = 'work', status = 'accepted', says = 1) => {
    f.ledger.db.prepare('INSERT INTO episodes(id,title,status,lane,opened_at,closed_at,first_inbound) VALUES(?,?,?,?,?,?,?)').run(id, `事 ${id}`, status, lane, ago(closedDaysAgo + 1), ago(closedDaysAgo), 'in-1');
    for (let i = 0; i < says; i++) {
      const u = f.writer.user(i ? `口径改一下 ${id} ${i}` : `帮我做 ${id}`, 'thr-main'); f.ledger.recordUser(u);
      f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(id, u.event_id);
    }
  };
  // 这件事里元做过一个动作；conv 给了就算在那条对话里做的。
  const step = (ep: string, o: { tool?: string; verb?: string; title?: string; detail?: string; status?: 'done' | 'failed'; conv?: string } = {}) => {
    const id = `turn-${ep}`;
    f.ledger.db.prepare("INSERT OR IGNORE INTO turns(id,via,source,status,started_at,episode_id,conv) VALUES(?,'web','chat','replied',?,?,?)").run(id, ago(2), ep, o.conv ?? null);
    f.ledger.db.prepare('INSERT INTO agent_steps(id,turn_id,seq,tool,verb,title,status,detail,started_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), id, Date.now() % 1_000_000, o.tool ?? 'bash', o.verb ?? '运行', o.title ?? '跑脚本', o.status ?? 'done', o.detail ?? 'command: ls', ago(2));
  };
  // 一次使用落在某件事里，那件事之后可以接一个信号。
  const use = (name: string, ep: string, daysAgo: number) => {
    const u = f.writer.user('再来一次', 'thr-main'); f.ledger.recordUser(u);
    f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(ep, u.event_id);
    event(name, 'used', ago(daysAgo), u.event_id);
  };
  const react = (ep: string, daysAgo: number) => signal(f.ledger, { episodeId: ep, targetKind: 'reply', targetId: `r-${ep}`, signal: 'correct', at: ago(daysAgo) });
  const candidates = (...cs: object[]) => f.fake.plan.push({ text: JSON.stringify({ candidates: cs }) });
  const review = (...basis: ('owner' | 'did' | 'note' | 'none')[]) => f.fake.plan.push({ text: JSON.stringify({ lines: basis.map((b, i) => ({ n: String(i + 1), basis: b })) }) });
  const learned = (kind: string) => f.ledger.db.prepare('SELECT line,action,settled_as FROM learned WHERE kind=? ORDER BY id').all(kind) as { line: string; action: string | null; settled_as: string | null }[];
  const cand = (name: string, episodes: string[]) => ({ name, description: '周报怎么做', body: '先查数据\n再写结论', episodes, why: '两次都这么做' });
  return { f, run, draft, put, live, event, episode, step, use, react, candidates, review, learned, cand };
}
const names = (dir: string) => existsSync(dir) ? readdirSync(dir) : [];

it('两件做成的活同一套做法，审查通过：技能直接上线，学到的多一行能撤的 skill_live', async () => {
  const { f, run, episode, candidates, review, learned, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-b'])); review('owner', 'owner');
  const r = await run();
  expect(r.status).toBe('ok');
  expect(names(join(f.dataDir, 'skills'))).toContain('周报');
  expect(learned('skill_live')).toEqual([{ line: '学会了「周报」：周报怎么做', action: 'undo', settled_as: null }]);
  expect(r.lines).toEqual(['学会了「周报」：周报怎么做']);
});

it('夜里补看：没来历的行去掉，剩下不够的整份不存，也不进待你定', async () => {
  const { f, run, episode, candidates, review, learned, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-b'])); review('owner', 'none');
  expect((await run()).status).toBe('noop');
  expect(names(join(f.dataDir, 'skills'))).not.toContain('周报');
  expect(existsSync(join(f.dataDir, 'skills', '.pending'))).toBe(false);
  expect(learned('skill_pending')).toEqual([]);
});

// 收下就起草：一件事就能存的两种走弯路，和顺顺当当的不存。
it('刚收下的活，主人说过两句以上，一件事就能存', async () => {
  const { f, draft, episode, candidates, review, learned, cand } = setup();
  episode('ep-a', 0, 'work', 'accepted', 2);
  candidates(cand('周报', ['ep-a'])); review('owner', 'owner');
  await draft();
  expect(names(join(f.dataDir, 'skills'))).toContain('周报');
  expect(learned('skill_live')).toHaveLength(1);
  expect(f.ledger.db.prepare("SELECT status FROM dream_runs WHERE job='draft'").all()).toEqual([{ status: 'ok' }]);
});

it('刚收下的活里有动作失败，一件事也能存', async () => {
  const { f, draft, episode, step, candidates, review, cand } = setup();
  episode('ep-a', 0); step('ep-a', { status: 'failed', detail: 'command: curl x' }); step('ep-a', { detail: 'command: curl y' });
  candidates(cand('周报', ['ep-a'])); review('did', 'owner');
  await draft();
  expect(names(join(f.dataDir, 'skills'))).toContain('周报');
});

it('一句话顺顺当当做完的单件不存', async () => {
  const { f, draft, episode, step, candidates, cand } = setup();
  episode('ep-a', 0); step('ep-a');
  candidates(cand('周报', ['ep-a']));
  await draft();
  expect(names(join(f.dataDir, 'skills'))).not.toContain('周报');
  expect(f.fake.requests).toHaveLength(1);
});

it('起草的请求里有这件事的动作列表', async () => {
  const { f, draft, episode, step, candidates } = setup();
  episode('ep-a', 0); step('ep-a', { detail: 'command: ls /数据/周报' });
  candidates();
  await draft();
  expect(f.fake.requests[0]?.body).toContain('做过的');
  expect(f.fake.requests[0]?.body).toContain('ls /数据/周报（成）');
});

it('没有新收下的活，不调模型', async () => {
  const { f, draft, episode, candidates, review, cand } = setup();
  await draft();
  expect(f.fake.requests).toHaveLength(0);
  episode('ep-a', 0, 'work', 'accepted', 2); candidates(cand('周报', ['ep-a'])); review('owner', 'owner');
  await draft();
  const asked = f.fake.requests.length;
  await draft();
  expect(f.fake.requests).toHaveLength(asked);
});

it('起草跑失败了，下一拍不重来；夜里再看这件事', async () => {
  const { f, draft, run, episode, candidates, review, cand } = setup();
  episode('ep-a', 0, 'work', 'accepted', 2);
  f.fake.plan.push({ status: 500 });
  await expect(draft()).rejects.toThrow();
  await draft();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.ledger.db.prepare("SELECT status FROM dream_runs WHERE job='draft'").all()).toEqual([{ status: 'failed' }]);
  candidates(cand('周报', ['ep-a'])); review('owner', 'owner');
  await run();
  expect(names(join(f.dataDir, 'skills'))).toContain('周报');
});

it('做这件事的是同一个 bot：技能挂给它', async () => {
  const { f, draft, episode, step, candidates, review, cand } = setup();
  const bot = insertBot(f.ledger.db, { name: '记账', role: '管账', skills: [], at: ago(5) });
  episode('ep-a', 0, 'work', 'accepted', 2); step('ep-a', { conv: bot.conv });
  candidates(cand('周报', ['ep-a'])); review('owner', 'owner');
  await draft();
  expect(getBot(f.ledger.db, bot.id)?.skills).toEqual(['周报']);
});

it('做这件事的不是同一个 bot：不挂', async () => {
  const { f, draft, episode, step, candidates, review, cand } = setup();
  const bot = insertBot(f.ledger.db, { name: '记账', role: '管账', skills: [], at: ago(5) });
  episode('ep-a', 0, 'work', 'accepted', 2); step('ep-a', { conv: bot.conv });
  episode('ep-b', 0, 'work', 'accepted', 2);
  candidates(cand('周报', ['ep-a', 'ep-b'])); review('owner', 'owner');
  await draft();
  expect(names(join(f.dataDir, 'skills'))).toContain('周报');
  expect(getBot(f.ledger.db, bot.id)?.skills).toEqual([]);
});

it('撤掉、归档技能后，学到的里那几行跟着了结', async () => {
  const { f, run, episode, candidates, review, learned, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-b'])); review('owner', 'owner');
  await run();
  f.ledger.db.prepare("INSERT INTO learned (kind,artifact,version,line,action,at) VALUES ('skill_revised','skill:周报',2,'改了技能「周报」','undo',?)").run(ago(0));
  expect(archiveLiveSkill(f.dataDir, f.ledger, '周报')).toBe(true);
  expect(learned('skill_live')).toMatchObject([{ settled_as: 'reject' }]);
  expect(learned('skill_revised')).toMatchObject([{ settled_as: 'reject' }]);
});

it('在学到的里点撤，新学的技能被归档', async () => {
  const { f, run, episode, candidates, review, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-b'])); review('owner', 'owner');
  await run();
  const id = (f.ledger.db.prepare("SELECT id FROM learned WHERE kind='skill_live'").get() as { id: number }).id;
  expect(settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, 'undo')).toEqual({ ok: true });
  expect(names(join(f.dataDir, 'skills'))).not.toContain('周报');
});

it('候选只引了一件事，不落地', async () => {
  const { f, run, episode, candidates, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-a']));
  const r = await run();
  expect(r.status).toBe('noop');
  expect(names(join(f.dataDir, 'skills'))).not.toContain('周报');
  expect(f.fake.requests).toHaveLength(1);
});

it('候选引的事不在取材里，不落地', async () => {
  const { f, run, episode, candidates, cand } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-不存在']));
  await run();
  expect(names(join(f.dataDir, 'skills'))).not.toContain('周报');
});

it('只算做成的工作道的事：聊天道的和没做成的不进取材', async () => {
  const { f, run, episode, candidates, cand } = setup();
  episode('ep-a', 3); episode('ep-chat', 2, 'chat'); episode('ep-bad', 2, 'work', 'abandoned');
  candidates(cand('周报', ['ep-a', 'ep-chat']), cand('周报二', ['ep-a', 'ep-bad']));
  await run();
  expect(names(join(f.dataDir, 'skills'))).toEqual([]);
});

it('候选和主人自己写的技能重名，不落地', async () => {
  const { f, run, put, episode, candidates, cand } = setup();
  put('周报'); episode('ep-a', 3); episode('ep-b', 2);
  candidates(cand('周报', ['ep-a', 'ep-b']));
  await run();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.ledger.db.prepare("SELECT 1 FROM skill_events WHERE name='周报' AND kind='proposed'").get()).toBeUndefined();
});

it('上次之后没有新关的事，不调模型', async () => {
  const { f, run, episode } = setup();
  episode('ep-a', 3); episode('ep-b', 2);
  saveRun(f.ledger, { job: 'skills', day: '2026-12-01', startedAt: ago(1), endedAt: ago(1), result: { status: 'noop', changes: 0, lines: [] } });
  const r = await run();
  expect(r.status).toBe('noop');
  expect(f.fake.requests).toHaveLength(0);
});

it('试用三次没被纠正的技能，记一行 skill_trial_pass；第二天再跑不重复', async () => {
  const { f, run, live, use, learned } = setup();
  live('周报', 'yuan', 10);
  for (const [i, d] of [8, 7, 6].entries()) { f.ledger.db.prepare('INSERT OR IGNORE INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run(`ep-${i}`, '事', 'open', ago(9), 'in-1'); use('周报', `ep-${i}`, d); }
  const first = await run();
  expect(learned('skill_trial_pass').map((l) => l.line)).toEqual(['「周报」试用三次没被纠正，转正了']);
  expect(first.lines).toEqual(['「周报」试用三次没被纠正，转正了']);
  await run();
  expect(learned('skill_trial_pass')).toHaveLength(1);
});

function failedTrial(s: ReturnType<typeof setup>) {
  s.live('周报', 'yuan', 10);
  s.f.ledger.db.prepare('INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run('ep-x', '事', 'open', ago(9), 'in-1');
  s.use('周报', 'ep-x', 8); s.react('ep-x', 7);
}

it('试用时被纠正过的技能，记一行要批的 skill_archive；已经挂着提议就不再提', async () => {
  const s = setup(); failedTrial(s);
  await s.run(); await s.run();
  expect(s.learned('skill_archive')).toEqual([{ line: '「周报」试用时被你纠正过，要不要归档', action: 'approve', settled_as: null }]);
});

it('试用被纠正后已经提过改进，不再提归档', async () => {
  const s = setup(); failedTrial(s);
  s.f.ledger.db.prepare("INSERT INTO learned (kind,artifact,version,line,action,at) VALUES ('skill_revise','skill:周报',2,'改一改','approve',?)").run(ago(1));
  await s.run();
  expect(s.learned('skill_archive')).toEqual([]);
});

it('90 天没用的技能提议归档', async () => {
  const s = setup(); s.live('旧技能', undefined, 91);
  const r = await s.run();
  expect(s.learned('skill_archive')).toEqual([{ line: '「旧技能」90 天没用过，要不要归档', action: 'approve', settled_as: null }]);
  expect(r.status).toBe('ok');
});

it('89 天没用的技能不提', async () => {
  const s = setup(); s.live('旧技能', undefined, 89);
  await s.run();
  expect(s.learned('skill_archive')).toEqual([]);
});

it('用过的技能按最后一次使用算：89 天前用过的不提，即使上线早已过 90 天', async () => {
  const s = setup(); s.live('旧技能', undefined, 200);
  s.event('旧技能', 'used', ago(89));
  await s.run();
  expect(s.learned('skill_archive')).toEqual([]);
});

it('90 天内提过一次归档的，不再提', async () => {
  const s = setup(); s.live('旧技能', undefined, 120);
  await s.run(); await s.run();
  expect(s.learned('skill_archive')).toHaveLength(1);
});

it('内置技能不进 90 天提议', async () => {
  const s = setup();
  await s.run();
  expect(s.learned('skill_archive')).toEqual([]);
});
