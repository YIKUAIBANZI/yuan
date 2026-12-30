import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { taskTools } from '../../src/agent/tools/tasks.ts';
import { stageReports } from '../../src/ledger/reports.ts';
import { landBranch, SELF_REPO } from '../../src/ops/self.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { present, testWorkers } from '../helpers.ts';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, product } from './kit.ts';

const temps: string[] = [];
const b = bare();
afterAll(() => { b.close(); for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function repoWith() {
  const repo = mkdtempSync(join(tmpdir(), 'yuan-land-')); temps.push(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@localhost', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  const commit = (files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) write(f, t); git('add', '-A'); git('commit', '-qm', 'x'); };
  return { repo, git, write, commit };
}

test('收工分支要么整个进主分支，要么原样说明原因、主仓库一个字不动', () => {
  // 署名要读全局配置。
  const home = mkdtempSync(join(tmpdir(), 'yuan-land-home-')); temps.push(home);
  writeFileSync(join(home, 'gitconfig'), '[user]\n  name = T\n  email = t@localhost\n');
  const before = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
  const counts: Record<string, number> = {};
  try {
    // 同一种历史只建一次仓库，没提交的文件和合进去的结果用 reset 退回。
    const built = new Map<string, ReturnType<typeof repoWith> & { head: string }>();
    const history = (conflict: boolean, migration: string) => {
      const key = `${conflict}${migration}`;
      let r = built.get(key);
      if (!r) {
        const x = repoWith();
        x.git('init', '-q', '-b', 'main');
        x.commit({ 'a.txt': '旧', 'b.txt': 'b', 'c.txt': 'c', 'apps/core/migrations/0001_x.sql': 'x' });
        x.git('checkout', '-qb', 'yuan/t');
        x.commit({ 'a.txt': '工人的', ...(migration !== 'none' && { 'apps/core/migrations/0002_w.sql': 'w' }) });
        x.git('checkout', '-q', 'main');
        x.commit({ 'c.txt': '主分支后来的', ...(conflict && { 'a.txt': '后来的' }), ...(migration === 'taken' && { 'apps/core/migrations/0002_m.sql': 'm' }) });
        built.set(key, r = { ...x, head: x.git('rev-parse', 'HEAD') });
      }
      return r;
    };
    const total = everyOne(product([false, true], ['none', 'free', 'taken'], ['clean', 'unrelated', 'touched']), ([conflict, migration, dirty]) => {
      const r = history(conflict, migration);
      r.git('reset', '-q', '--hard', r.head);
      if (dirty === 'touched') r.write('a.txt', '没提交的'); if (dirty === 'unrelated') r.write('b.txt', '没提交的');
      // v2 带分支头的提交号，一条命令看全。
      const state = () => [r.git('status', '--porcelain=v2', '--branch'), readFileSync(join(r.repo, 'a.txt'), 'utf8')];
      const was = state();
      const expected = migration === 'taken' ? 'migration_clash' : conflict ? 'conflict' : dirty === 'touched' ? 'in_flight' : 'ok';
      const got = landBranch(r.repo, 'yuan/t', '标题');
      expect(got.ok ? 'ok' : got.code).toBe(expected);
      counts[expected] = (counts[expected] ?? 0) + 1;
      if (got.ok) {
        r.git('merge-base', '--is-ancestor', 'yuan/t', 'main');
        const [status, a] = state();
        const changes = (s: string) => s.split('\n').filter((l) => !l.startsWith('#'));
        expect([a, changes(status as string)]).toEqual(['工人的', changes(was[0] as string)]);
      } else expect(state()).toEqual(was);
    });
    expect(total).toBe(18);
  } finally { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before; }
  expect(Object.keys(counts).sort()).toEqual(['conflict', 'in_flight', 'migration_clash', 'ok']);
});

const OUTCOMES = ['done', 'failed', 'cancelled', 'end'] as const;
test('做完的元自身仓库单，汇报明示改动还在任务分支上，别的单不提', () => {
  const t = b.plain('改自己');
  let said = 0;
  expect(everyOne(product(OUTCOMES, [SELF_REPO, '/elsewhere', null]), ([outcome, repo]) => b.scratch(() => {
    b.run("UPDATE tickets SET status='ended',outcome=?,mandate=? WHERE id=?", outcome, JSON.stringify({ repo }), t.id);
    stageReports(b.ledger, Date.now());
    const [report] = b.all<{ body: string }>("SELECT body FROM inbound WHERE source='report'");
    const mine = outcome === 'done' && repo === SELF_REPO;
    expect((report?.body ?? '').includes('还在任务分支上')).toBe(mine);
    if (mine) said++;
  }))).toBe(12);
  expect(said).toBe(1);
});

test('聊天里收下做完的单：元自身仓库的回话说改动还没换上', async () => {
  const f = yuanFixture(); let n = 0; let told = 0; let quiet = 0;
  const self = '/self-repo';
  const workers = testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } });
  for (const [repo, title] of [[self, '甲'], ['/other', '乙'], [self, '丙']] as const) {
    const turnId = `turn${++n}`;
    f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,body,processed,created_at,turn_id) VALUES(?,'chat','thr-main','收下吧',1,'x',?)").run(`in${n}`, turnId);
    f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES(?,?,'g','ended','done',?,'x','x')").run(`t${n}`, title, JSON.stringify({ repo }));
    const tools = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId, threadId: 'thr-main', banzText: '收下吧', selfRepo: self, wake() {}, updated() {} });
    const out = (await present(tools.find((x) => x.name === 'accept_task')).execute('c', { ticket_id: `t${n}`, asked: '收下吧' })).details as { ok: boolean; text?: string };
    expect(out.ok).toBe(true);
    expect(out.text?.includes('还在任务分支上')).toBe(repo === self);
    if (repo === self) told++; else quiet++;
  }
  expect([told, quiet]).toEqual([2, 1]);
});
