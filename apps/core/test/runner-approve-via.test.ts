// 工人要删文件、balanced 档要问人：审批发往 Banz 最近说话的渠道，不能因为查错列抛 no such column。
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_PERMISSION_POLICY, type Effect } from '@yuan/shared';
import type { Approver } from '../src/agent/brain/types.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { git } from '../src/workers/worktree.ts';
import { testConfig, testWorkers, waitFor } from './helpers.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

it('balanced 档工人请求 rm report.txt：弹审批，channel 取最近一条 chat 的 via，批准后工人收到放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-approve-via-'));
  initDataDir(dir);
  const repo = join(dir, 'repo'); mkdirSync(repo);
  git(repo, ['init']); git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', 'base']);
  const log = join(dir, 'rpc.jsonl');
  const ledger = new Ledger(dir);
  const ticket = new Tickets(ledger).dispatch('dispatch:approve-via', { title: 'task', goal: 'goal', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  ledger.db.prepare("INSERT INTO inbound (id,source,body,created_at,via) VALUES ('in-web','chat','先在网页说','2026-01-01T00:00:00Z','web')").run();
  ledger.db.prepare("INSERT INTO inbound (id,source,body,created_at,via) VALUES ('in-tg','chat','再在电报说','2026-01-01T00:00:01Z','telegram')").run();
  const asks: Parameters<Approver>[0][] = [];
  const approve = vi.fn<Approver>(async (ask) => { asks.push(ask); return { allow: true, reason: 'Banz 批准' }; });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  // 仓库必须留在沙盒可写的 TMPDIR 内；是否询问由用例明确指定，不依赖机器的临时目录位置。
  const runner = new WorkerRunner({ policy: () => ({ ...DEFAULT_PERMISSION_POLICY, allow_tmp_delete: false }), ledger, dataDir: dir, workers, env: { PATH: process.env.PATH, HOME: dir, YUAN_TEST_KEY: 'fake' }, config: testConfig(dir, 'http://127.0.0.1:1'), approve,
    adapter: { start: (input) => new AcpAdapter({ env: { PATH: process.env.PATH, HOME: dir }, command: { command: process.execPath, args: [fileURLToPath(new URL('./fakes/rm-ask-agent.mjs', import.meta.url)), log] } }).start(input) },
    emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true });
  cleanups.push(async () => { await runner.close(); ledger.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  const effect = ledger.db.prepare("SELECT * FROM effects WHERE kind='start_assignment'").get() as Effect;
  await runner.execute(effect);
  await waitFor(() => { try { return readFileSync(log, 'utf8').includes('permission_result'); } catch { return false; } });
  expect(approve).toHaveBeenCalledTimes(1);
  expect(asks[0]).toMatchObject({ channel: 'telegram', tool: 'Bash', detail: 'rm report.txt' });
  expect(readFileSync(log, 'utf8')).toContain('"outcome":"selected"');
});
