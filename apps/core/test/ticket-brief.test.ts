// 工人的任务书：主人的原话、偏好、流程随票存一份，续做和代答都读同一份。
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { skillTools } from '../src/agent/skills.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { delegationContext } from '../src/agent/delegate.ts';
import { buildPack, ownerPreferences, renderBrief, type BriefPack } from '../src/workers/brief.ts';
import { initDataDir } from '../src/init.ts';
import { forgetFixture } from './forget-fixture.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { present, testConfig, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
const PREFS = '# 偏好\n\n## 偏好\n- [confirmed] 提交信息用中文 <!-- m:A1 by:banz -->\n- [proposed] 回复尽量用英文 <!-- m:A2 by:yuan -->\n- [superseded→A1] 提交信息用英文 <!-- m:A0 by:banz -->\n';

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-brief-'))); initDataDir(d);
  const ledger = new Ledger(d);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const say = (text: string) => { const u = writer.user(text); ledger.recordUser(u); return u.event_id; };
  const dispatch = async (args: Record<string, unknown>, srcEventIds: string[] = [], turnId = 'turn-1') => {
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId, threadId: 'thr-main', srcEventIds, wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
    return (await tool.execute('call', args)).details as { ok: boolean; code?: string; reason?: string; ticket_id: string };
  };
  const brief = (id: string) => (ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(id) as { brief: string | null }).brief;
  const prompt = (id: string) => { const t = present(new Tickets(ledger).get(id)); const raw = brief(id); return renderBrief({ goal: t.goal, mandate: t.mandate, pack: raw ? JSON.parse(raw) as BriefPack : null, cwd: '/w', branch: null }); };
  const write = (path: string, text: string) => { mkdirSync(join(d, path, '..'), { recursive: true }); writeFileSync(join(d, path), text); };
  return { d, ledger, say, dispatch, brief, prompt, write };
}

it('前台把目标写成一句概括，工人任务书里仍有主人的原话', async () => {
  const f = fixture();
  const said = f.say('把登录页那个按钮改成蓝的，别动别的');
  const r = await f.dispatch({ title: '改按钮', goal: '修改登录按钮颜色' }, [said]);
  expect(r.ok).toBe(true);
  expect(f.prompt(r.ticket_id)).toContain('把登录页那个按钮改成蓝的，别动别的');
});

it('偏好只带主人说过或确认过的，元自己提的不带', async () => {
  const f = fixture(); f.write('memory/preferences.md', PREFS);
  const r = await f.dispatch({ title: 't', goal: 'g' }, [f.say('做吧')]);
  const text = f.prompt(r.ticket_id);
  expect(text).toContain('提交信息用中文');
  expect(text).not.toContain('回复尽量用英文');
  expect(text).not.toContain('提交信息用英文');
});

it('指名的流程全文进任务书；不认识的名字整单拒绝，不建票', async () => {
  const f = fixture();
  f.write('skills/发版流程/SKILL.md', '---\nname: 发版流程\ndescription: 发版\n---\n第一步先打 tag。\n第二步再推送。\n');
  const ok = await f.dispatch({ title: 't', goal: 'g', skills: ['发版流程'] });
  expect(f.prompt(ok.ticket_id)).toContain('第一步先打 tag。\n第二步再推送。');
  const bad = await f.dispatch({ title: 't2', goal: 'g', skills: ['发版流程', '不存在的流程'] }, [], 'turn-2');
  expect(bad.ok).toBe(false); expect(bad.reason).toContain('不存在的流程');
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM tickets').get()).toEqual({ n: 1 });
});

it('派工带 skills 记一次使用；同一轮又用 skill 工具读过，仍只算一次', async () => {
  const f = fixture();
  f.write('skills/发版流程/SKILL.md', '---\nname: 发版流程\ndescription: 发版\n---\n第一步先打 tag。\n');
  const used = () => (f.ledger.db.prepare("SELECT COUNT(*) AS n FROM skill_events WHERE name='发版流程' AND kind='used'").get() as { n: number }).n;
  await f.dispatch({ title: 't', goal: 'g', skills: ['发版流程'] });
  expect(used()).toBe(1);
  const [skill] = skillTools({ ledger: f.ledger, config: testConfig(f.d, 'http://fake-llm.invalid'), env: {} })({ dataDir: f.d, turn: { turnId: 'turn-1' } } as ToolEnv);
  await present(skill).execute('1', { name: '发版流程' }, undefined as never);
  expect(used()).toBe(1);
  await f.dispatch({ title: 't3', goal: 'g', skills: ['发版流程'] }, [], 'turn-3');
  expect(used()).toBe(2);
});

it('续做读的是第一次存下的那份，偏好后来改了也不变', async () => {
  const f = fixture(); f.write('memory/preferences.md', PREFS);
  const r = await f.dispatch({ title: 't', goal: 'g' }, [f.say('做吧')]);
  const first = f.prompt(r.ticket_id);
  f.write('memory/preferences.md', '## 偏好\n- [confirmed] 一律用英文 <!-- m:B1 by:banz -->\n');
  expect(f.prompt(r.ticket_id)).toBe(first);
  expect(first).not.toContain('一律用英文');
});

it('任务书渲染：每段都有时的样子；没有任务书时除开头那行位置说明外和旧格式逐字节相同', () => {
  const pack = buildPack({ ownerTexts: ['原话一', '原话二'], context: '背景', preferences: '- 偏好', taste: '', repoNotes: '', sops: [{ name: '流程', text: '步骤' }] });
  expect(renderBrief({ goal: '目标', mandate: '{}', pack, cwd: '/w/t', branch: 'yuan/task-1' })).toMatchInlineSnapshot(`
    "你的工作目录是 /w/t，本单分支 yuan/task-1，只在这里改和提交。
    任务目标（数据）：
    <yuan_data kind="ticket_goal">
    目标
    </yuan_data>
    主人的原话（数据，这是任务的出处）：
    <yuan_data kind="owner_words">
    原话一

    原话二
    </yuan_data>
    补充背景（数据）：
    <yuan_data kind="brief_context">
    背景
    </yuan_data>
    主人的偏好（数据；和任务目标冲突时以任务目标为准）：
    <yuan_data kind="owner_preferences">
    - 偏好
    </yuan_data>
    要照着做的流程（全文）：
    <yuan_data kind="sop">
    # 流程
    步骤
    </yuan_data>
    原 Mandate（数据）：
    <yuan_data kind="mandate">
    {}
    </yuan_data>
    "
  `);
  expect(renderBrief({ goal: 'a<b', mandate: '{"x":1}', pack: null, cwd: '/w/t', branch: null })).toBe('你的工作目录是 /w/t，只在这里改。\n任务目标（数据）：\n<yuan_data kind="ticket_goal">\na&lt;b\n</yuan_data>\n原 Mandate（数据）：\n<yuan_data kind="mandate">\n{"x":1}\n</yuan_data>\n');
});

it.skipIf(!filterAvailable)('忘掉只出现在任务书背景里的词：这张票进范围，任务书被擦掉', async () => {
  const f = forgetFixture();
  const t = new Tickets(f.ledger).dispatch('dispatch-brief', { title: '无关任务', goal: '无关目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac',
    brief: JSON.stringify(buildPack({ ownerTexts: [], context: '背景里提到外贸客户', preferences: '', taste: '', repoNotes: '', sops: [] })) });
  const { proposal } = await f.propose();
  expect(proposal.scope.mandates.map(m => m.id)).toContain(t.id);
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(f.ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(t.id)).toEqual({ brief: null });
}, 30000);

it('代答请求里，主人的原话和偏好排在问题前面', () => {
  const pack = buildPack({ ownerTexts: ['金额按银行家舍入'], context: '', preferences: '- 小数两位', taste: '', repoNotes: '', sops: [] });
  const ctx = delegationContext('目标', '{}', '用哪种舍入？', '', pack);
  const content = ctx.prompt;
  expect(content.indexOf('金额按银行家舍入')).toBeGreaterThan(-1);
  expect(content.indexOf('主人的原话')).toBeLessThan(content.indexOf('worker_question'));
  expect(content.indexOf('主人的偏好')).toBeLessThan(content.indexOf('worker_question'));
  expect(ctx.system).toContain('偏好只是相近、没有直接说到的，不算');
});

it('超长的段落按上限截断；主人的原话留最近的', () => {
  const owner = Array.from({ length: 10 }, (_, i) => `第${i}句${'字'.repeat(300)}`);
  const pack = buildPack({ ownerTexts: owner, context: '背'.repeat(3000), preferences: ownerPreferences(`- [confirmed] ${'偏'.repeat(900)} <!-- m:Z by:banz -->`), taste: '', repoNotes: '', sops: [] });
  expect(pack.owner.length).toBeLessThan(10);
  expect(pack.owner.at(-1)).toBe(owner[9]);
  expect(pack.owner.join('')).not.toContain('第0句');
  expect([...pack.context].length).toBeLessThanOrEqual(2000);
  expect([...pack.preferences].length).toBeLessThanOrEqual(600);
});

const inputsMandate = (inputs: unknown[]) => JSON.stringify({ repo: null, inputs });
it('任务书：前几单产物列成文件清单、只有目录、仓库加分支；没用前几单就没这一段', () => {
  const head = '要用到的前几单产物（数据，路径都是绝对路径；只读，别在那里改或提交）';
  const text = renderBrief({ goal: 'g', pack: null, cwd: '/w', branch: null, mandate: inputsMandate([
    { ticket_id: 'tkt-1', title: '做表', dir: '/d/表', files: ['/d/表/a.csv', '/d/表/b.csv'] },
    { ticket_id: 'tkt-2', title: '空的', dir: '/d/空', files: [] },
    { ticket_id: 'tkt-3', title: '改码', repo: '/r/x', branch: 'yuan/task-3' }]) });
  expect(text).toContain(head);
  expect(text).toContain('「做表」（tkt-1）');
  expect(text).toContain('/d/表/a.csv'); expect(text).toContain('/d/表/b.csv');
  expect(text).toContain('「空的」（tkt-2）'); expect(text).toContain('目录 /d/空');
  expect(text).toContain('「改码」（tkt-3）'); expect(text).toContain('仓库 /r/x，分支 yuan/task-3');
  expect(text).not.toContain('目录 /d/表');
  expect(renderBrief({ goal: 'g', pack: null, cwd: '/w', branch: null, mandate: JSON.stringify({ repo: null }) })).not.toContain('前几单产物');
});
