// 元改自己：派工自动带上做法和在途文件，任务书要求真用一遍，主人说合就合进来，撞了主仓库一个字不动。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { listSkills } from '../src/agent/skills.ts';
import { SELF_SKILL } from '../src/ops/self.ts';
import { depsStale } from '../src/restart.ts';
import { deliveryContext } from '../src/verify/judge.ts';
import { renderBrief, type BriefPack } from '../src/workers/brief.ts';
import { yuanFixture } from './agent-helpers.ts';
import { present, testWorkers } from './helpers.ts';

type Out = { ok: boolean; code?: string; reason?: string; text?: string; ticket_id?: string };
const temps: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

function rig() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-self-'))); temps.push(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  const commit = (files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) write(f, t); git('add', '-A'); git('commit', '-qm', 'x'); };
  // 名字写在全局配置里，和他的机器一样。
  const home = mkdtempSync(join(tmpdir(), 'yuan-self-home-')); temps.push(home);
  writeFileSync(join(home, 'gitconfig'), '[user]\n  name = Banz\n  email = banz@example.com\n'); vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, 'gitconfig'));
  git('init', '-q', '-b', 'feat/v1');
  commit({ 'a.txt': '旧', 'b.txt': 'b', 'apps/core/migrations/0001_x.sql': 'x' });
  const f = yuanFixture(); const db = f.ledger.db; let n = 0;
  const workers = testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } });
  const use = async (name: string, said: string, args: Record<string, unknown>) => {
    const turnId = `turn-${++n}`;
    db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at,turn_id) VALUES (?,'chat','thr-main',?,1,'x',?)").run(`in-${n}`, said, turnId);
    const tools = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId, threadId: 'thr-main', banzText: said, selfRepo: repo, wake() {}, updated() {} });
    return (await present(tools.find((t) => t.name === name)).execute('call', args)).details as Out;
  };
  /** 一张做完的票，改动在它自己的分支上；主仓库回到 feat/v1。 */
  const done = (id: string, files: Record<string, string>, o: { repo?: string; outcome?: string } = {}) => {
    const branch = `yuan/${id}`;
    git('checkout', '-qb', branch); commit(files); git('checkout', '-q', 'feat/v1');
    db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,'ended',?,?,'x','x')").run(id, `修${id}`, '目标', o.outcome ?? 'done', JSON.stringify({ repo: o.repo ?? repo }));
    db.prepare("INSERT INTO sessions (id,worker,node_id,cwd,branch,created_at) VALUES (?,'codex','mac',?,?,'x')").run(`s-${id}`, repo, branch);
    db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'codex','mac','completed')").run(`as-${id}`, id, `s-${id}`);
    return branch;
  };
  const read = (file: string) => readFileSync(join(repo, file), 'utf8');
  const accepted = (id: string) => (db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get(id) as { accepted_at: string | null }).accepted_at !== null;
  return { ...f, db, repo, git, write, commit, use, done, read, accepted };
}

it('说「合进来」：改动进主仓库当前分支，一起收下，合并记录署主人的名，告诉他怎么换上', async () => {
  const r = rig(); r.done('t1', { 'a.txt': '新' });
  const out = await r.use('land_task', '合进来', { ticket_id: 't1', asked: '合进来' });
  expect(out).toMatchObject({ ok: true }); expect(out.text).toContain('pnpm yuan restart');
  expect(r.read('a.txt')).toBe('新'); expect(r.accepted('t1')).toBe(true);
  expect(r.git('log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Banz <banz@example.com> / Banz <banz@example.com>');
  expect(r.git('log', '-1', '--format=%an %s')).toBe('Banz merge: 修t1（yuan/t1）');
  expect((await r.use('land_task', '合进来', { ticket_id: 't1', asked: '合进来' })).text).toContain('已经在 feat/v1 里');
});

it('他只回一个「合」也算数；他没说过的话不算', async () => {
  const r = rig(); r.done('t1', { 'a.txt': '新' });
  expect(await r.use('land_task', '看起来不错', { ticket_id: 't1', asked: '合进来吧' })).toMatchObject({ ok: false, code: 'asked_not_found' });
  expect(await r.use('land_task', '先不合，我再看看', { ticket_id: 't1', asked: '合' })).toMatchObject({ ok: false, code: 'asked_not_found' });
  expect(r.read('a.txt')).toBe('旧');
  expect(await r.use('land_task', '合', { ticket_id: 't1', asked: '合' })).toMatchObject({ ok: true });
});

it('和后来的改动撞了、迁移号撞了、碰到没提交的文件：主仓库一个字不动，也不收下', async () => {
  const r = rig();
  r.done('conflict', { 'a.txt': '工人的' }); r.done('number', { 'apps/core/migrations/0002_worker.sql': 'y' }); r.done('busy', { 'b.txt': '工人的' });
  r.commit({ 'a.txt': '后来的', 'apps/core/migrations/0002_mine.sql': 'z' }); r.write('b.txt', '没提交的');
  const head = r.git('rev-parse', 'HEAD');
  const land = (id: string) => r.use('land_task', '合进来', { ticket_id: id, asked: '合进来' });
  const conflict = await land('conflict'); expect(conflict).toMatchObject({ ok: false, code: 'conflict' }); expect(conflict.reason).toContain('a.txt');
  const number = await land('number'); expect(number).toMatchObject({ ok: false, code: 'migration_clash' }); expect(number.reason).toContain('0002_worker.sql');
  const busy = await land('busy'); expect(busy).toMatchObject({ ok: false, code: 'in_flight' }); expect(busy.reason).toContain('b.txt');
  expect(r.git('rev-parse', 'HEAD')).toBe(head); expect(r.git('status', '--porcelain')).toBe('M b.txt');
  expect(['conflict', 'number', 'busy'].map(r.accepted)).toEqual([false, false, false]);
});

it('在途改动和这单不沾边：照样合，没提交的、暂存的、没跟踪的原样留着', async () => {
  const r = rig(); r.commit({ 'c.txt': 'c' }); r.done('t1', { 'a.txt': '新', 'd/new.txt': '新文件' });
  r.write('c.txt', '暂存的'); r.git('add', 'c.txt'); r.write('b.txt', '没提交的'); r.write('e.txt', '没跟踪的');
  expect(await r.use('land_task', '合进来', { ticket_id: 't1', asked: '合进来' })).toMatchObject({ ok: true });
  expect(['a.txt', 'd/new.txt', 'b.txt', 'c.txt', 'e.txt'].map(r.read)).toEqual(['新', '新文件', '没提交的', '暂存的', '没跟踪的']);
  expect(r.git('diff', '--cached', '--name-only')).toBe('c.txt');
  expect(r.git('show', '--name-only', '--format=%P', '--first-parent', 'HEAD').split('\n').slice(1).filter(Boolean)).toEqual(['a.txt', 'd/new.txt']);
});

it('失败的单、别的仓库的单合不进来', async () => {
  const r = rig(); r.done('bad', { 'a.txt': '新' }, { outcome: 'failed' }); r.done('other', { 'b.txt': '新' }, { repo: '/somewhere/else' });
  expect((await r.use('land_task', '合进来', { ticket_id: 'bad', asked: '合进来' })).ok).toBe(false);
  expect(await r.use('land_task', '合进来', { ticket_id: 'other', asked: '合进来' })).toMatchObject({ ok: false, code: 'other_repo' });
});

it('收下改元自己的单：提醒改动还没换上；别的仓库不提', async () => {
  const r = rig(); r.done('t1', { 'a.txt': '新' }); r.done('t2', { 'b.txt': '新' }, { repo: '/somewhere/else' });
  expect((await r.use('accept_task', '收下吧', { ticket_id: 't1', asked: '收下吧' })).text).toContain('land_task');
  expect((await r.use('accept_task', '收下吧', { ticket_id: 't2', asked: '收下吧' })).text).not.toContain('land_task');
});

it('派工改元自己：大脑没点技能也带上做法，并把没提交的文件告诉工人', async () => {
  const r = rig(); r.write('b.txt', '没提交的');
  // 公开的那份不带这个技能，测试自己放一个。
  mkdirSync(join(r.dataDir, 'skills', SELF_SKILL), { recursive: true });
  writeFileSync(join(r.dataDir, 'skills', SELF_SKILL, 'SKILL.md'), `---\nname: ${SELF_SKILL}\ndescription: 改元自己\n---\n先看 git 状态。\n`);
  expect(listSkills(r.dataDir).map((s) => s.name)).toContain(SELF_SKILL);
  const out = await r.use('dispatch_task', '把回复改短点', { title: '回复改短', goal: '回复改短', repo: r.repo });
  const pack = JSON.stringify(r.db.prepare('SELECT * FROM tickets WHERE id=?').get(out.ticket_id));
  expect(pack).toContain(SELF_SKILL); expect(pack).toContain('b.txt');
});

it('改元自己的单点满 3 个技能，做法照样自动带上', async () => {
  const r = rig();
  const names = ['甲术', '乙术', '丙术'];
  for (const name of [...names, SELF_SKILL]) {
    mkdirSync(join(r.dataDir, 'skills', name), { recursive: true });
    writeFileSync(join(r.dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n做法\n`);
  }
  const out = await r.use('dispatch_task', '把回复改短点', { title: '回复改短', goal: '回复改短', repo: r.repo, skills: names });
  expect(out).toMatchObject({ ok: true });
  const { brief } = r.db.prepare('SELECT brief FROM tickets WHERE id=?').get(out.ticket_id) as { brief: string };
  for (const name of [...names, SELF_SKILL]) expect(brief).toContain(name);
});

it('任务书：改元自己的单要求真用一遍，别的仓库没有', () => {
  const brief = (repo: string) => renderBrief({ goal: 'g', mandate: JSON.stringify({ repo }), acceptance: null, pack: null as BriefPack | null, cwd: '/w', branch: 'yuan/x' }, '/self');
  expect(brief('/self')).toContain('pnpm try'); expect(brief('/other')).not.toContain('pnpm try');
});

it('看交付的那次提问：改元自己的单会问有没有真用过', () => {
  const ask = (self: boolean) => deliveryContext({ title: 't', goal: 'g', owner: 'o', delivered: 'd', changes: 'c', self }).system;
  expect(ask(true)).toContain('没真用过'); expect(ask(false)).not.toContain('没真用过');
});

it('重启前看依赖：锁文件和装好的不一样才装，没有锁文件不装', () => {
  const root = mkdtempSync(join(tmpdir(), 'yuan-deps-')); temps.push(root);
  expect(depsStale(root)).toBe(false);
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'a'); expect(depsStale(root)).toBe(true);
  mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true }); writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), 'a'); expect(depsStale(root)).toBe(false);
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'b'); expect(depsStale(root)).toBe(true);
});
