import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import type { CoreEvent, Effect, PermissionPolicy, WorkerStart, WorkerHandle } from '@yuan/shared';
import type { Approver } from '../src/agent/brain/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { recordRedactions } from '../src/ledger/redactions.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import type { McpHub } from '../src/agent/mcp.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { git } from '../src/workers/worktree.ts';
import { initDataDir } from '../src/init.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { setMemoryPick } from '../src/memory/llm.ts';
import { testConfig, testWorkers, present } from './helpers.ts';
import { createPairCode } from '../src/pairing.ts';
import { addApproval } from '../src/ledger/inbox.ts';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup();
});
export function fixture(scene = 'cancel', startHook?: (input: WorkerStart, adapter: AcpAdapter) => Promise<WorkerHandle>, options: { delegationTimeoutMs?: number; cancelGraceMs?: number; workerEvent?: () => void; externalTools?: () => McpHub | undefined; approve?: Approver; policy?: () => PermissionPolicy } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-m3-'));
  initDataDir(d);
  const repo = join(d, 'repo');
  mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', 'base']);
  const log = join(d, 'rpc.jsonl');
  let ledger = new Ledger(d);
  let tickets = new Tickets(ledger);
  const hub = new StreamHub();
  const events: CoreEvent[] = [];
  hub.subscribe(e => events.push(e));
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  const writer = new MemoryWriter({
    dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai',
    onRedact: (id, source, hits) => recordRedactions(ledger, id, source, hits)
  });
  const config = testConfig(d, 'http://127.0.0.1:1');
  config.models.router = null;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: d, YUAN_TEST_KEY: 'fake' };
  const router = new Yuan({
    dataDir: d, ledger, config, writer, env: {}, workers, emit: e => hub.publish(e)
  });
  const makeRunner = () => new WorkerRunner({
    ledger, dataDir: d, workers, env, config, ...options, adapter: {
      start: input => {
        const adapter = new AcpAdapter({
          env: {
            PATH: process.env.PATH, HOME: d
          }, command: {
            command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), scene, log]
          }
        });
        return startHook ? startHook(input, adapter) : adapter.start(input);
      }
    }, emit: e => hub.publish(e), wakeEffects: () => {
    }, wakeRouter: () => {
    }, cancelGraceMs: 'cancelGraceMs' in options ? options.cancelGraceMs : scene === 'ignore-cancel' ? 40 : 1000, confirmExit: () => true
  });
  let runner = makeRunner();
  const ticket = tickets.dispatch('dispatch:m3', {
    title: 'task', goal: 'goal', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: []
  });
  const makeApp = () => createHttpApp({
    dataDir: d, config, ledger, writer, yuan: router, hub, port: () => 8765
  });
  let app = makeApp();
  let cookie = '';
  const req = (path: string, body?: unknown, auth = cookie) => app.request(`http://yuan.localhost:8765${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: {
      Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json', Cookie: auth
    }, ...(body !== undefined && {
      body: JSON.stringify(body)
    })
  });
  const pair = async () => {
    const p = createPairCode(d);
    const response = await req('/api/pair', {
      code: p.code
    });
    return present(response.headers.get('set-cookie')).split(';')[0] ?? '';
  };
  const effects = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid').all() as Effect[];
  const execute = async (kind: Effect['kind']) => {
    const e = present(effects().find(e => e.kind === kind && e.status === 'pending'));
    const result = await runner.execute(e);
    ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    return result;
  };
  cleanups.push(async () => {
    hub.close();
    await runner.close();
    await router.close();
    ledger.close();
    rmSync(ticketTmpPath(ticket.id), {
      recursive: true, force: true
    });
    rmSync(d, {
      recursive: true, force: true
    });
  });
  return {
    yuan: router, d, repo, log, ticket, workers, writer, events, hub, req, pair, effects, execute, config, env, get ledger() {
      return ledger;
    }, get tickets() {
      return tickets;
    }, get runner() {
      return runner;
    }, get app() {
      return app;
    }, latest: () => present(tickets.latest(ticket.id)), rows: () => readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s) as Record<string, unknown>), auth: async () => {
      cookie = await pair();
      return cookie;
    }, restart: async () => {
      await runner.close();
      ledger.close();
      // 元还握着旧账本（真 core 是整个进程重启）：别让它再从关掉的账本里查主人挑了谁。
      setMemoryPick(config, async () => undefined);
      ledger = new Ledger(d);
      tickets = new Tickets(ledger);
      runner = makeRunner();
      app = makeApp();
    }
  };
}
// 旧账本里留下的「越权补充」：blocked 的 steer 加一张 steer_action 卡。现在的代码不再产生它，但批、拒、停任务仍要处理。
export function legacyBlockedSteer(f: { ledger: Ledger; ticket: { id: string } }, text: string): string {
  const steerId = `str-legacy-${text}`;
  const a = f.ledger.db.prepare('SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(f.ticket.id) as { id: string } | undefined;
  f.ledger.db.prepare("INSERT INTO steers(id,ticket_id,source,text,router_text,status,assignment_id,reason,created_at,op_id) VALUES(?,?,'card',?,NULL,'blocked',?,NULL,?,?)")
    .run(steerId, f.ticket.id, text, a?.id ?? null, new Date().toISOString(), `legacy:${text}`);
  return addApproval(f.ledger, f.ticket.id, 'steer_action', { steer_id: steerId, text, categories: ['push'] });
}
