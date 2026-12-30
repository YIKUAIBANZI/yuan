// 技能一个库：系统提示最多列 20 个，没列的按名字还读得到；一件活自己挑的技能最多 3 个。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listSkills, recordSkillVersion, skillShelf, skillsBlock, skillTools } from '../src/agent/skills.ts';
import { planTools } from '../src/agent/tools/plans.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { insertBot } from '../src/bots/store.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { yuanFixture } from './agent-helpers.ts';
import { present, testConfig, testWorkers } from './helpers.ts';

const DAY = 86_400_000;
// 上海时间 6 月 15 日 14:00。
const NOW = new Date('2026-06-15T06:00:00Z');
const at = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const id = (i: number) => `s${String(i).padStart(2, '0')}`;

function library(count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-shelf-'));
  const ledger = new Ledger(dir);
  const put = (name: string) => {
    mkdirSync(join(dir, 'skills', name), { recursive: true });
    writeFileSync(join(dir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明 ${name}\n---\n做法 ${name}\n`);
  };
  // 号越大越新。
  for (let i = 0; i < count; i++) {
    put(id(i)); recordSkillVersion(ledger, dir, id(i), 'owner', '测试');
    ledger.db.prepare('UPDATE versions SET created_at=? WHERE artifact=?').run(at(200 - i), `skill:${id(i)}`);
  }
  const used = (name: string, when: string) => ledger.db.prepare("INSERT INTO skill_events (id,name,kind,turn_id,at) VALUES (?,?,'used',?,?)").run(`${name}-${when}`, name, `${name}-${when}`, when);
  const shelf = (mine: string[] = [], now = NOW) => skillShelf(ledger, dir, { mine, now, timezone: 'Asia/Shanghai' });
  const block = (now = NOW) => { const s = shelf([], now); return skillsBlock(s.listed, s.rest.length); };
  const builtin = listSkills(dir).filter((s) => s.builtin).map((s) => s.name);
  return { dir, ledger, put, used, shelf, block, builtin };
}
const names = (list: { name: string }[]) => list.map((s) => s.name);
const byName = (list: string[]) => [...list].sort((a, b) => a.localeCompare(b));

it('超过 20 个：名下、随包、近 30 天用过的、新的依次占位，列出来按名字排，末尾说还有几个', () => {
  const l = library(30);
  l.used(id(1), at(10)); l.used(id(2), at(40));
  const s = l.shelf([id(0)]);
  const room = 20 - l.builtin.length - 2;
  const newest = Array.from({ length: room }, (_, i) => id(29 - i));
  expect(names(s.listed)).toEqual(byName([id(0), ...l.builtin, id(1), ...newest]));
  expect(names(s.rest)).toContain(id(2));
  expect(skillsBlock(s.listed, s.rest.length)).toMatch(new RegExp(`还有 ${30 + l.builtin.length - 20} 个没列.*$`));
});

it('主人刚放进来、还没有版本的技能算最新的', () => {
  const l = library(30);
  l.put('zz-刚放的');
  expect(names(l.shelf().listed)).toContain('zz-刚放的');
});

it('不超过 20 个：全列，没有「没列」那句', () => {
  const l = library(3);
  const s = l.shelf();
  expect(names(s.listed)).toEqual(byName([...l.builtin, id(0), id(1), id(2)]));
  expect(skillsBlock(s.listed, s.rest.length)).not.toContain('没列');
});

it('当天用过没列出来的技能，单子一字不变；过了主人时区的零点才换', () => {
  const l = library(30);
  const before = l.block();
  expect(before).not.toContain(`- ${id(0)}：`);
  l.used(id(0), '2026-06-15T06:05:00Z');
  expect(l.block(new Date('2026-06-15T15:59:00Z'))).toBe(before);
  expect(l.block(new Date('2026-06-15T16:01:00Z'))).toContain(`- ${id(0)}：`);
});

const skillTool = (l: ReturnType<typeof library>, more: Partial<ToolEnv> = {}) => {
  const [tool] = skillTools({ ledger: l.ledger, config: testConfig(l.dir, 'http://fake-llm.invalid'), env: {} })({ dataDir: l.dir, turn: { turnId: 't1' }, ...more } as ToolEnv);
  return async (args: { name?: string }) => (present(tool).execute('1', args, undefined as never).then((r) => (r.content[0] as { text: string }).text));
};

it('skill 不带 name：给出没列出来的那些；都列得下就说没有别的', async () => {
  const l = library(30);
  const text = await skillTool(l)({});
  const rest = names(skillShelf(l.ledger, l.dir, { mine: [], now: new Date(), timezone: 'Asia/Shanghai' }).rest);
  expect(rest.length).toBeGreaterThan(0);
  for (const name of rest) expect(text).toContain(`- ${name}：`);
  expect(text.match(/^- /gm)).toHaveLength(rest.length);
  expect(await skillTool(library(2))({})).toContain('没有别的');
});

it('bot 按名字读得到不在自己名下的技能', async () => {
  const l = library(3);
  const bot = insertBot(l.ledger.db, { name: '记账', role: '管账', skills: [id(0)], at: at(1) });
  const read = skillTool(l, { bot: { id: bot.id, name: bot.name, conv: bot.conv } });
  expect(await read({ name: id(2) })).toContain(`做法 ${id(2)}`);
});

const FOUR = ['甲', '乙', '丙', '丁'];
function crowded() {
  const f = yuanFixture();
  for (const name of FOUR) {
    mkdirSync(join(f.dataDir, 'skills', name), { recursive: true });
    writeFileSync(join(f.dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n---\n做法\n`);
  }
  const count = () => (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get() as { n: number }).n;
  return { ...f, count };
}

it('派工带 4 个技能被拒，3 个能派出去', async () => {
  const f = crowded();
  const workers = testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
  const send = async (skills: string[]) => (await tool.execute(String(skills.length), { title: '做周报', goal: '做周报', skills })).details;
  expect(await send(FOUR)).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(f.count()).toBe(0);
  expect(await send(FOUR.slice(0, 3))).toMatchObject({ ok: true });
  expect(f.count()).toBe(1);
});

it('清单里的一步带 4 个技能整张退回，3 个能过', async () => {
  const f = crowded(); const tickets = new Tickets(f.ledger);
  const tool = present(planTools({ ledger: f.ledger, writer: f.writer, dataDir: f.dataDir, deviceId: 'mac', changed() {},
    turn: { id: 'turn-1', threadId: 'thr-main', episodeId: null, srcEventIds: ['in-1'], source: 'chat' },
    deps: { tickets, prepare: (step, extra) => ({ ok: true, input: { title: step.title, goal: step.expect, taskDir: join(f.dataDir, 'tasks', step.key), worker: 'codex', threadId: extra.threadId, nodeId: 'mac', srcEventIds: extra.srcEventIds, inputs: [] } }) },
  }).find((t) => t.name === 'plan'));
  const write = async (skills: string[]) => (await tool.execute(String(skills.length), { title: '周报', steps: [{ key: 'a', title: '做周报', expect: '周报', skills }] })).details;
  expect(await write(FOUR)).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(f.count()).toBe(0);
  expect(await write(FOUR.slice(0, 3))).toMatchObject({ ok: true });
});
