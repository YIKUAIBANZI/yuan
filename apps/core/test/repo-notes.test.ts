// 仓库经验：工人干完活留下的经验，只进以后同一个仓库的任务书，前台、长期记忆和整理都看不见。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { canRead } from '../src/agent/hands/paths.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { consolidate } from '../src/memory/consolidate.ts';
import { computeForgetScope } from '../src/memory/forget.ts';
import { estimateTokens } from '../src/memory/inject.ts';
import { dreamJobs, startLane } from '../src/memory/lane.ts';
import { REPO_NOTES_TOKENS, repoNotesFile } from '../src/memory/repo-notes.ts';
import { renderBrief, type BriefPack } from '../src/workers/brief.ts';
import { forgetFixture } from './forget-fixture.ts';
import { handsEnv } from './hands-fixture.ts';
import { present, testWorkers } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { SLOW } from './slow.ts';

const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
const now = () => new Date('2026-11-29T08:00:00Z');
const pass = [{ criterion: '测试通过', status: 'pass' }];
const answer = (...ops: unknown[]) => JSON.stringify({ ops });
const add = (text: string) => ({ op: 'add', text });

type Notes = { id: string; text: string; src?: string[]; at?: string }[];
const notesText = (repo: string, list: Notes) =>
  `# ${repo}\n${list.map(e => `- ${e.text} <!-- m:${e.id} tkt:tkt-old${e.src?.length ? ` src:${e.src.join(',')}` : ''} at:${e.at ?? '2026-11-01'} -->\n`).join('')}`;

function setup() {
  const f = memoryFixture(); f.config.memory.consolidate_daily_max = 0;
  const root = realpathSync(f.dataDir);
  const repo = (name: string) => { const dir = join(root, name); mkdirSync(dir, { recursive: true }); spawnSync('git', ['init', '-q', dir]); return dir; };
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const dispatchTool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', srcEventIds: [], wake() {}, updated() {} }).find(t => t.name === 'dispatch_task'));
  const dispatch = async (repoDir: string, title = '改点东西') => {
    const d = (await dispatchTool.execute('call', { title, goal: '在仓库里改点东西', repo: repoDir })).details as { ok: boolean; ticket_id: string; reason?: string };
    expect(d.ok, d.reason).toBe(true);
    return d.ticket_id;
  };
  const mandateRepo = (id: string) => (JSON.parse((f.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(id) as { mandate: string }).mandate) as { repo: string | null }).repo;
  // 任务结束、验收过、那件事关单：提炼的前提。
  const finish = (id: string, o: { outcome?: string; episode?: string; verification?: { criterion: string; status: string }[]; repo?: null } = {}) => {
    const episode = `ep-${id}`;
    f.ledger.db.prepare('INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run(episode, '一件事', o.episode ?? 'accepted', now().toISOString(), 'in-1');
    f.ledger.db.prepare("UPDATE tickets SET status='ended', outcome=?, episode_id=? WHERE id=?").run(o.outcome ?? 'done', episode, id);
    if (o.repo === null) f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.repo',NULL) WHERE id=?").run(id);
    f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES(?,'worker','thr-main',?,?,?)").run(`in-${id}`, id,
      JSON.stringify({ verification: o.verification ?? pass, verdict: 'pass', worker_claim: { text: '先跑 pnpm install 再测，不然缺依赖' } }), now().toISOString());
  };
  // 已有历史对话、而且闲了一阵，空闲拍才会往下走；流水是按真实时钟写的，车道的钟拨到一天后。只看仓库经验这一件。
  f.writer.user('改一下这个仓库');
  let later = 0; const wait = (min: number) => { later += min * 60_000; };
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true, now: () => new Date(Date.now() + 86_400_000 + later), intervalMs: 3_600_000, jobs: { repo_notes: dreamJobs.repo_notes } });
  const tick = async () => { await lane.tick(); };
  const noted = (id: string) => (f.ledger.db.prepare('SELECT noted_at FROM tickets WHERE id=?').get(id) as { noted_at: string | null }).noted_at;
  const calls = () => (f.ledger.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE role='repo_notes'").get() as { n: number }).n;
  const notes = (repoDir: string) => f.writer.readMemory(repoNotesFile(repoDir)).text;
  const brief = (id: string) => {
    const t = present(new Tickets(f.ledger).get(id));
    const raw = (f.ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(id) as { brief: string | null }).brief;
    return renderBrief({ goal: t.goal, mandate: t.mandate, acceptance: null, pack: raw ? JSON.parse(raw) as BriefPack : null, cwd: '/w', branch: null });
  };
  return { ...f, wait, root, repo, dispatch, mandateRepo, finish, lane, tick, noted, calls, notes, brief };
}

it('空闲拍提炼一次：记下经验、写 noted_at、记一条模型调用，再来一拍不重复调用', async () => {
  const f = setup(); const id = await f.dispatch(f.repo('alpha')); f.finish(id);
  f.fake.plan.push({ text: answer(add('先跑 pnpm install，缺依赖时测试会假红')) });
  await f.tick();
  expect(f.noted(id)).not.toBeNull();
  expect(f.calls()).toBe(1);
  const repo = f.mandateRepo(id) ?? '';
  expect(f.notes(repo)).toContain('先跑 pnpm install，缺依赖时测试会假红');
  await f.tick();
  expect(f.calls()).toBe(1); expect(f.fake.requests).toHaveLength(1);
  await f.lane.stop();
});

it('只有关单且验过的才提炼：那件事没关、任务失败、验收没过、没仓库都不调模型', async () => {
  const f = setup();
  const open = await f.dispatch(f.repo('a')); f.finish(open, { episode: 'open' });
  const failed = await f.dispatch(f.repo('b')); f.finish(failed, { outcome: 'failed' });
  const unverified = await f.dispatch(f.repo('c')); f.finish(unverified, { verification: [...pass, { criterion: '界面截图对', status: 'fail' }] });
  const bare = await f.dispatch(f.repo('d')); f.finish(bare, { repo: null });
  await f.tick();
  expect(f.fake.requests).toHaveLength(0); expect(f.calls()).toBe(0);
  for (const id of [open, failed, unverified, bare]) expect(f.noted(id)).toBeNull();
  await f.lane.stop();
});

it('超时关单的那件事也提炼', async () => {
  const f = setup(); const id = await f.dispatch(f.repo('slow')); f.finish(id, { episode: 'timeout' });
  f.fake.plan.push({ text: answer(add('构建要先清缓存')) });
  await f.tick();
  expect(f.noted(id)).not.toBeNull();
  await f.lane.stop();
});

it('同一个仓库的下一张任务书带上这条经验并标明没经主人确认，别的仓库不带', async () => {
  const f = setup(); const repoA = f.repo('alpha'); const repoB = f.repo('beta');
  const first = await f.dispatch(repoA); f.finish(first);
  f.fake.plan.push({ text: answer(add('部署前必须先跑 make seed')) });
  await f.tick();
  const same = await f.dispatch(repoA, '补一个导出按钮'); const other = await f.dispatch(repoB);
  const text = f.brief(same);
  expect(text).toContain('没经主人确认');
  expect(text).toContain('部署前必须先跑 make seed');
  expect(f.brief(other)).not.toContain('部署前必须先跑 make seed');
  await f.lane.stop();
});

it('超过 800 token：先加、再让模型合并删除，结果落在上限内，模型调了两次', async () => {
  const f = setup(); const repoDir = f.repo('big'); const id = await f.dispatch(repoDir); f.finish(id);
  const repo = f.mandateRepo(id) ?? '';
  const old = Array.from({ length: 7 }, (_, i) => ({ id: `rn${i + 1}`, text: String.fromCodePoint(0x4e00 + i).repeat(100), at: `2026-11-0${i + 1}` }));
  f.writer.writeRepoNotes(repoNotesFile(repo), notesText(repo, old), []);
  f.fake.plan.push({ text: answer(add('新经验：' + '新'.repeat(96))) });
  f.fake.plan.push({ text: JSON.stringify({ ops: [{ op: 'merge', ids: ['rn1', 'rn2'], text: '合并后的旧经验' }, { op: 'delete', id: 'rn3' }] }) });
  await f.tick();
  const text = f.notes(repo);
  expect(f.fake.requests).toHaveLength(2);
  expect(estimateTokens(text)).toBeLessThanOrEqual(REPO_NOTES_TOKENS);
  expect(text).toContain('合并后的旧经验'); expect(text).toContain('新'.repeat(96));
  expect(text).not.toContain(old[1]?.text ?? ''); expect(text).not.toContain(old[2]?.text ?? '');
  expect(text).toContain(old[3]?.text ?? '');
  expect(f.noted(id)).not.toBeNull();
  await f.lane.stop();
});

it('超限后模型一条也没合并，就从最旧的删到上限内', async () => {
  const f = setup(); const repoDir = f.repo('big'); const id = await f.dispatch(repoDir); f.finish(id);
  const repo = f.mandateRepo(id) ?? '';
  const old = Array.from({ length: 7 }, (_, i) => ({ id: `rn${i + 1}`, text: String.fromCodePoint(0x4e00 + i).repeat(100), at: `2026-11-0${i + 1}` }));
  f.writer.writeRepoNotes(repoNotesFile(repo), notesText(repo, old), []);
  f.fake.plan.push({ text: answer(add('新经验：' + '新'.repeat(96))) });
  f.fake.plan.push({ text: answer() });
  await f.tick();
  const text = f.notes(repo);
  expect(f.fake.requests).toHaveLength(2);
  expect(estimateTokens(text)).toBeLessThanOrEqual(REPO_NOTES_TOKENS);
  expect(text).not.toContain(old[0]?.text ?? '');
  expect(text).toContain('新'.repeat(96)); expect(text).toContain(old[6]?.text ?? '');
  await f.lane.stop();
});

it('模型答不成样（不是 JSON、指向不存在的条目）就不算提炼过，隔一会儿再试，答对了再记', async () => {
  const f = setup(); const id = await f.dispatch(f.repo('flaky')); f.finish(id);
  f.fake.plan.push({ text: '不是 JSON' }, { text: '还是不是 JSON' });
  await f.tick(); await f.tick();
  expect(f.noted(id)).toBeNull(); expect(f.fake.requests).toHaveLength(2);
  f.wait(6);
  f.fake.plan.push({ text: answer({ op: 'update', id: 'rn99', text: '改一条不存在的' }) }, { text: answer({ op: 'update', id: 'rn99', text: '改一条不存在的' }) });
  await f.tick();
  expect(f.noted(id)).toBeNull();
  f.wait(16);
  f.fake.plan.push({ text: answer(add('测试要连本地数据库')) });
  await f.tick();
  expect(f.noted(id)).not.toBeNull();
  expect(f.notes(f.mandateRepo(id) ?? '')).toContain('测试要连本地数据库');
  await f.lane.stop();
});

it('每日整理看不见仓库经验：不补主人标记、不进目录、不进整理提示词', async () => {
  const f = memoryFixture(); const repo = '/tmp/some-repo'; const file = repoNotesFile(repo);
  f.writer.writeRepoNotes(file, `# ${repo}\n- 没有标记的一条经验\n- 带标记的一条经验 <!-- m:rn1 tkt:tkt-old at:2026-11-01 -->\n`, []);
  f.writer.user('今天聊点别的');
  f.fake.plan.push({ text: JSON.stringify({ actions: [] }) });
  await consolidate({ ...f, variant: 'purpose', now, env: { YUAN_TEST_KEY: 'fake' } });
  expect(f.fake.requests).toHaveLength(1);
  const prompt = f.fake.requests[0]?.body ?? '';
  expect(prompt).not.toContain('没有标记的一条经验'); expect(prompt).not.toContain('带标记的一条经验');
  const text = f.writer.readMemory(file).text;
  expect(text).toContain('- 没有标记的一条经验\n');
  expect(text).not.toContain('by:');
  expect(f.writer.readMemory('MEMORY.md').text).not.toContain('repos/');
});

it('前台读不到：read_memory、remember 都拒绝，工人的读权限也关着，前台提示词里没有正文', async () => {
  const f = memoryFixture(); const repo = '/tmp/some-repo'; const file = repoNotesFile(repo);
  f.writer.writeRepoNotes(file, notesText(repo, [{ id: 'rn1', text: '只给工人看的独家经验' }]), []);
  const said = f.writer.user('记一下这个'); f.ledger.recordUser(said);
  const all = memoryTools({ dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, turnId: 'turn-1', batch: f.ledger.pending().filter(p => p.id === said.event_id) });
  const call = async (name: string, args: object) => (await present(all.find(t => t.name === name)).execute('test', args)).details;
  expect(await call('read_memory', { path: `memory/${file}` })).toMatchObject({ ok: false, code: 'repo_notes' });
  expect(await call('remember', { text: '想写进仓库经验', file })).toMatchObject({ ok: false, code: 'repo_notes' });
  expect(f.writer.readMemory(file).text).not.toContain('想写进仓库经验');

  const { dataDir, env } = handsEnv();
  expect(canRead(env.hands, join(dataDir, 'memory', file))).toBe(false);
  expect(canRead(env.hands, join(dataDir, 'memory/profile.md'))).toBe(true);

  f.fake.plan.push({ text: '好的' });
  await f.say('你好');
  expect(f.fake.requests.length).toBeGreaterThan(0);
  for (const r of f.fake.requests) expect(r.body).not.toContain('只给工人看的独家经验');
});

it('忘掉一句原话：出处指向它的经验条目进范围、被删，别的条目留着', async () => {
  vi.setConfig({ testTimeout: 30000 * SLOW });
  const f = forgetFixture(); const repo = '/tmp/some-repo'; const file = repoNotesFile(repo);
  f.writer.writeRepoNotes(file, notesText(repo, [
    { id: 'rn1', text: '从那句原话学到的做法', src: [f.source.event_id] },
    { id: 'rn2', text: '和原话无关的做法', src: [f.other.event_id] },
  ]), [f.source.event_id, f.other.event_id]);
  const scope = computeForgetScope(f.dataDir, f.ledger, ['外贸'], null);
  const hit = scope.memory_items.filter(i => i.file === `memory/${file}`);
  expect(hit).toHaveLength(1); expect(hit[0]?.item_id).toBe('rn1');
  if (!filterAvailable) return;
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  const text = readFileSync(join(f.dataDir, 'memory', file), 'utf8');
  expect(text).not.toContain('从那句原话学到的做法'); expect(text).toContain('和原话无关的做法');
});

it('忘掉一个只出现在某条经验里的词：只删那一条', async () => {
  vi.setConfig({ testTimeout: 30000 * SLOW });
  const f = forgetFixture(); const repo = '/tmp/some-repo'; const file = repoNotesFile(repo);
  f.writer.writeRepoNotes(file, notesText(repo, [
    { id: 'rn1', text: '用蓝莓这个内部代号的分支别动', src: [f.other.event_id] },
    { id: 'rn2', text: '发布前先跑冒烟脚本', src: [f.other.event_id] },
  ]), [f.other.event_id]);
  const scope = computeForgetScope(f.dataDir, f.ledger, ['蓝莓'], null);
  const hit = scope.memory_items.filter(i => i.file === `memory/${file}`);
  expect(hit.map(i => i.item_id)).toEqual(['rn1']);
  if (!filterAvailable) return;
  const { proposal } = await f.propose(['蓝莓']);
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  const text = readFileSync(join(f.dataDir, 'memory', file), 'utf8');
  expect(text).not.toContain('蓝莓'); expect(text).toContain('发布前先跑冒烟脚本');
});
