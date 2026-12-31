import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git } from '../../src/workers/worktree.ts';
import { inprocFixture } from '../inproc-fixture.ts';
import { everyOne } from './kit.ts';

// 准备阶段的每一步都能按下开关让它抛错。
const broken = vi.hoisted(() => ({ step: '' }));
const trip = (step: string) => { if (broken.step === step) throw new Error(`坏在 ${step}`); };
vi.mock('../../src/workers/run/prepare.ts', async (real) => {
  const m = await real<typeof import('../../src/workers/run/prepare.ts')>();
  return { ...m, prepareWorkspace: (...a: Parameters<typeof m.prepareWorkspace>) => { trip('备工作区'); return m.prepareWorkspace(...a); } };
});
vi.mock('../../src/ledger/task-grants.ts', async (real) => {
  const m = await real<typeof import('../../src/ledger/task-grants.ts')>();
  return { ...m, liveGrants: (...a: Parameters<typeof m.liveGrants>) => { trip('读临时授权'); return m.liveGrants(...a); } };
});
vi.mock('../../src/workers/access.ts', async (real) => {
  const m = await real<typeof import('../../src/workers/access.ts')>();
  return { ...m, grantedReads: (...a: Parameters<typeof m.grantedReads>) => { trip('读放开的路径'); return m.grantedReads(...a); } };
});
vi.mock('../../src/workers/run/prompt.ts', async (real) => {
  const m = await real<typeof import('../../src/workers/run/prompt.ts')>();
  return { ...m, promptNotes: (...a: Parameters<typeof m.promptNotes>) => { trip('备提示'); return m.promptNotes(...a); } };
});

type Fixture = ReturnType<typeof inprocFixture>;
const repo = (f: Fixture) => join(f.d, 'repo');
// 每种坏法回一个「原因里该有的话」。
const breakages: Record<string, (f: Fixture, cwd: string) => RegExp> = {
  工作区被切走分支: (_f, cwd) => { git(cwd, ['switch', '-c', 'elsewhere']); return /^已有 worktree 与任务分支不符$/u; },
  // 只删目录会照分支自动找回来，分支又被别处占着才真的开不了。
  工作区被删且分支被占: (f, cwd) => {
    const branch = git(cwd, ['branch', '--show-current']).trim();
    rmSync(cwd, { recursive: true }); git(repo(f), ['worktree', 'prune']); git(repo(f), ['worktree', 'add', join(f.d, 'taken'), branch]);
    return /already (used by worktree|checked out)/u;
  },
  仓库被挪走: (f) => { renameSync(repo(f), `${repo(f)}-moved`); return /路径不存在/u; },
  ...Object.fromEntries(['备工作区', '读临时授权', '读放开的路径', '备提示'].map((step) => [step, () => { broken.step = step; return new RegExp(`^坏在 ${step}$`, 'u'); }])),
};

it('续跑时起工人进程之前哪一步坏了，这一轮都按真实原因失败，不当连接中断', async () => {
  const seen: { name: string; error: string; want: RegExp; kind: string; status: string; queued: unknown; faults: unknown; spawned: number; ticket: string | undefined }[] = [];
  for (const [name, breakIt] of Object.entries(breakages)) {
    broken.step = '';
    const f = inprocFixture();
    await f.run();
    const cwd = f.tickets.session(f.latest().session_id).cwd as string;
    await f.end();
    const nudge = f.latest(); expect(nudge.status, name).toBe('queued');
    const want = breakIt(f, cwd);
    const kind = await f.run();
    const after = f.tickets.assignment(nudge.id);
    seen.push({ name, want, kind, status: after.status, error: String(after.error), spawned: f.inputs.length, ticket: f.tickets.get(f.ticket.id)?.status,
      queued: f.ledger.db.prepare("SELECT COUNT(*) FROM effects WHERE status='pending' AND kind IN ('start_assignment','resume')").pluck().get(),
      faults: f.ledger.db.prepare("SELECT COUNT(*) FROM worker_events WHERE kind IN ('unknown','worker_error','stalled')").pluck().get() });
  }
  broken.step = '';
  expect(everyOne(seen, (s) => {
    expect(s).toMatchObject({ kind: 'resume', status: 'failed', ticket: 'ended', queued: 0, faults: 0, spawned: 1 });
    expect(s.error).toMatch(s.want);
  })).toBe(7);
});
