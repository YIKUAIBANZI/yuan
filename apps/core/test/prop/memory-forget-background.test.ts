import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { setNote } from '../../src/activities/note.ts';
import { skillsJob, syncSkillCandidatesPrompt } from '../../src/agent/skill-growth.ts';
import { recordSkillEvent, recordSkillVersion } from '../../src/agent/skills.ts';
import { repoNotesFile, noteRepo } from '../../src/memory/repo-notes.ts';
import { fillRecents } from '../../src/recents/fill.ts';
import { improveJob, syncImprovePrompt } from '../../src/rsi/index.ts';
import { refreshSuggestions } from '../../src/suggest/generate.ts';
import { syncTastePrompt, tasteJob } from '../../src/taste/job.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const until = async (check: () => boolean) => { while (!check()) await new Promise(r => setTimeout(r, 10)); };
const env = { YUAN_TEST_KEY: 'fake' };

test('品味归纳等模型时忘掉的话，归纳完不会写回账本', async () => {
  const f = forgetRig(); syncTastePrompt(f.ledger);
  const u = f.heard('别再提暗号甲');
  const gate = createGate();
  f.fake.plan.push({ gate, text: JSON.stringify({ rules: [{ domain: 'communication', rule: '某事不要提', support: [{ ref: u.event_id, kind: 'correct', quote: '暗号甲' }] }] }) });
  const job = tasteJob({ ...f, env, now: () => new Date(), signal: new AbortController().signal });
  await until(() => f.fake.requests.length === 1);
  f.forget(['暗号甲']);
  gate.release(); await job;
  const rows = [...f.ledger.db.prepare('SELECT detail AS t FROM feedback').all(), ...f.ledger.db.prepare('SELECT evidence AS t FROM taste_rules').all()];
  expect(JSON.stringify(rows)).not.toContain('暗号甲');
});

test('仓库经验等模型时忘掉的行，写完不会回到文件和历史里', async () => {
  const f = forgetRig(); const repo = '/tmp/prop-repo'; const file = repoNotesFile(repo); const now = new Date().toISOString();
  f.writer.writeRepoNotes(file, `# ${repo}\n- 暗号甲要先跑 <!-- m:rn1 tkt:old at:2026-11-01 -->\n`, []);
  f.ledger.db.prepare("INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES('ep','事','accepted',?,'x')").run(now);
  f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,outcome,mandate,episode_id,created_at,updated_at) VALUES('tk','改','改','ended','done',?,'ep',?,?)").run(JSON.stringify({ repo, src_event_ids: [] }), now, now);
  f.ledger.db.prepare("INSERT INTO inbound(id,source,ticket_id,body,created_at,processed) VALUES('w','worker','tk',?,?,1)").run(JSON.stringify({ verdict: 'pass', verification: [{ criterion: 'c', status: 'pass' }] }), now);
  const gate = createGate();
  f.fake.plan.push({ gate, text: JSON.stringify({ ops: [{ op: 'add', text: '装依赖再跑测试' }] }) });
  const job = noteRepo({ config: f.config, env, dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, now: () => new Date() });
  await until(() => f.fake.requests.length === 1);
  f.forget(['暗号甲']);
  expect(f.writer.readMemory(file).text).not.toContain('暗号甲');
  gate.release(); await job;
  expect(f.writer.readMemory(file).text + f.git('log', '-p', '--all')).not.toContain('暗号甲');
});

/** 账本里哪几张表还有这个词。 */
const leaked = (f: ReturnType<typeof forgetRig>, word: string) => {
  const tables = f.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'archive_fts%'").pluck().all() as string[];
  return tables.filter((t) => JSON.stringify(f.ledger.db.prepare(`SELECT * FROM "${t}"`).all()).includes(word));
};

test('补记近况、想推荐时等模型，中途忘掉的话不会写回来；没忘时照常写', async () => {
  for (const forgot of [false, true]) {
    const f = forgetRig(); const now = new Date();
    const u = f.heard('周末去看暗号甲');
    const during = (answer: object) => async () => { if (forgot && f.ledger.db.prepare("SELECT 1 FROM inbound WHERE body LIKE '%暗号甲%'").get()) f.forget(['暗号甲']); return JSON.stringify(answer); };
    const filled = await fillRecents({ ledger: f.ledger, timezone: f.config.timezone, now, owner: [{ id: u.event_id, text: u.text }], reply: '好',
      complete: during({ ops: [{ op: 'add', kind: 'context', text: '周末去看暗号甲' }] }) });
    f.heard('又说起暗号甲');
    const suggested = await refreshSuggestions({ ledger: f.ledger, timezone: f.config.timezone, now, memory: '',
      complete: during({ items: [{ title: '准备暗号甲', why: '你周末要去看暗号甲', ask: '帮我准备暗号甲' }] }) });
    expect([filled.applied, suggested.kept]).toEqual(forgot ? [0, 0] : [1, 1]);
    if (forgot) expect(leaked(f, '暗号甲')).toEqual([]);
  }
});

function skillRig() {
  const f = forgetRig(); syncImprovePrompt(f.ledger); syncSkillCandidatesPrompt(f.ledger);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const episode = (id: string) => {
    f.ledger.db.prepare("INSERT INTO episodes(id,title,status,lane,opened_at,closed_at,first_inbound) VALUES(?,'一件事','accepted','work',?,?,'x')").run(id, ago(3), ago(1));
    const u = f.heard('写周报，先查暗号甲'); f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(id, u.event_id);
    return u;
  };
  const ctx = { ...f, env, now: () => new Date(), signal: new AbortController().signal };
  const review = (gate?: ReturnType<typeof createGate>) => f.fake.plan.push({ ...(gate && { gate }), text: JSON.stringify({ lines: [1, 2].map((n) => ({ n: String(n), basis: 'owner' })) }) });
  return { ...f, ago, episode, ctx, review };
}

test('归纳技能等模型或等审查时忘掉的话，不会存成新技能', async () => {
  for (const at of [undefined, 0, 1]) {
    const f = skillRig(); f.episode('ep-a'); f.episode('ep-b');
    const gates = [createGate(), createGate()] as const;
    f.fake.plan.push({ gate: gates[0], text: JSON.stringify({ candidates: [{ name: '周报', description: '周报怎么做', body: '先查暗号甲\n再写结论', episodes: ['ep-a', 'ep-b'] }] }) }); f.review(gates[1]);
    const job = skillsJob(f.ctx).then(() => 'ok', () => 'failed');
    for (const [i, gate] of gates.entries()) {
      if (at !== undefined && i > at) break;
      await until(() => f.fake.requests.length === i + 1);
      if (at === i) f.forget(['暗号甲']);
      gate.release();
    }
    expect(await job).toBe(at === undefined ? 'ok' : 'failed');
    expect(existsSync(join(f.dataDir, 'skills', '周报'))).toBe(at === undefined);
    if (at !== undefined) expect(leaked(f, '暗号甲')).toEqual([]);
  }
});

test('照纠正改技能，等改法或等审查时忘掉的话，都不会写进技能', async () => {
  for (const at of [0, 1, 2]) {
    const f = skillRig(); const folder = join(f.dataDir, 'skills', '周报');
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'SKILL.md'), '---\nname: 周报\ndescription: 说明\nauthor: yuan\n---\n旧步骤\n');
    recordSkillVersion(f.ledger, f.dataDir, '周报', 'yuan', '测试');
    f.ledger.db.prepare('UPDATE versions SET created_at=?').run(f.ago(9));
    const u = f.episode('ep-a');
    recordSkillEvent(f.ledger, { name: '周报', kind: 'used', turnId: u.event_id });
    f.ledger.db.prepare("UPDATE skill_events SET at=? WHERE kind='used'").run(f.ago(2));
    setNote(f.ledger, u.event_id, '先查暗号甲');
    const gates = [createGate(), createGate()] as const;
    f.fake.plan.push({ gate: gates[0], text: JSON.stringify({ diagnosis: '没先查暗号甲', body: '先查暗号甲\n再写结论' }) }); f.review(gates[1]);
    const job = improveJob(f.ctx).then((r) => r.changes, () => 'failed');
    for (const [i, gate] of gates.entries()) {
      await until(() => f.fake.requests.length === i + 1);
      if (at === i + 1) f.forget(['暗号甲']);
      gate.release();
    }
    expect(await job).toBe(at ? 'failed' : 1);
    if (at) expect(leaked(f, '暗号甲')).toEqual([]);
    expect(readFileSync(join(folder, 'SKILL.md'), 'utf8').includes('暗号甲')).toBe(!at);
  }
});
