import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { ensureWorktree, git, validateRepo } from '../src/workers/worktree.ts';
import { present, testConfig } from './helpers.ts';

const home = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => home.path }));
let dir: string; let repo: string; let ledger: Ledger;
let workers: ReturnType<typeof loadWorkers>;
let dispatch: ReturnType<typeof taskTools>[number];
let dispatchWith: () => ReturnType<typeof taskTools>[number];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-repo-test-'))); home.path = dir;
  const config = testConfig(dir, 'http://fake.invalid'); ledger = new Ledger(dir);
  repo = join(dir, 'x'); mkdirSync(repo); git(repo, ['init']);
  git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  workers = loadWorkers(join(dir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } };
  // 工具说明在建工具时按 sandbox 定下来，改了 workers.sandbox 要重建。
  dispatchWith = () => present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer: new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: config.timezone }), workers, dataDir: dir, deviceId: 'mac', turnId: 'test', threadId: 'main', wake: () => {}, updated: () => {} })[0]);
  dispatch = dispatchWith();
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
it('dispatch ~/x stores the expanded path and ensureWorktree uses the same repository', async () => {
  const result = (await dispatch.execute('call', { title: 'x', goal: 'g', repo: '~/x' })).details as { ok: boolean; ticket_id: string };
  expect(result.ok).toBe(true);
  const ticket = present(new Tickets(ledger).get(result.ticket_id));
  const mandate = JSON.parse(ticket.mandate) as { repo: string };
  expect(mandate.repo).toBe(repo);
  const tree = ensureWorktree(dir, ticket.id, ticket.title, mandate.repo);
  expect(resolve(git(tree.cwd, ['rev-parse', '--git-common-dir']))).toBe(join(repo, '.git'));
});
it('bare ~ expands to homedir, while ~user remains unsupported', () => {
  home.path = repo;
  expect(validateRepo('~')).toBe(repo);
  expect(() => validateRepo('~banz/x')).toThrow();
});
it('guessed /home and nonexistent tilde paths return the original input', async () => {
  for (const input of ['/home/guessed-banz/x', '~/missing']) {
    expect((await dispatch.execute('call', { title: 'x', goal: 'g', repo: input })).details).toEqual({ ok: false, code: 'repo_rejected', reason: `路径不存在：${input}` });
  }
});
it.each([true, false])('a git repo outside any list is dispatchable (sandbox %s)', async (sandbox) => {
  workers.sandbox = sandbox;
  const outside = join(dir, 'outside'); mkdirSync(outside); git(outside, ['init']);
  git(outside, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  expect((await dispatch.execute('call', { title: 'x', goal: 'g', repo: '~/outside' })).details).toMatchObject({ ok: true });
});
it('a non-git folder is still rejected', async () => {
  mkdirSync(join(dir, 'plain'));
  const r = (await dispatch.execute('call', { title: 'x', goal: 'g', repo: '~/plain' })).details as { ok: boolean; code: string; reason: string };
  expect(r).toMatchObject({ ok: false, code: 'repo_rejected' });
  expect(r.reason).toContain('不是 git 仓库的根目录');
});
it.each([true, false])('tool description says any named repo can be dispatched and to pass ~ unchanged (sandbox %s)', (sandbox) => {
  workers.sandbox = sandbox;
  const d = dispatchWith();
  expect(d.description).toContain('主人点名的仓库都能派');
  expect(d.description).not.toContain(repo);
  expect(d.description).toContain('原样传');
  expect(d.description).toContain('不要自己猜 home');
});
