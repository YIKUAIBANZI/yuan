// 模型页连上的第三方 agent 当工人：接活、交回报告；连上就进工人表、手上有活不让断；模型页的默认模型和档位落到开工上。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { findIn, loadAgents, scanAgents } from '../src/agent/brain/catalog.ts';
import type { AgentShelf } from '../src/agent/brain/chain.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { mountBrain } from '../src/http/brain.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { providerWorkers } from '../src/workers/registry.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { setSetting } from '../src/settings/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fakeKeychain, present, testLive, waitFor } from './helpers.ts';
import { fixture } from './m3-fixture.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';

const fakeFile = fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url));
type F = ReturnType<typeof fixture>;
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s) as Record<string, unknown>) : [];
const events = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT e.kind,e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? ORDER BY e.id').all(ticketId) as { kind: string; payload: string }[];
const last = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(ticketId) as { status: string; error: string | null } | undefined;
const settled = (f: F, ticketId: string) => () => { const a = last(f, ticketId); return !!a && !['queued', 'starting', 'running', 'stop_requested'].includes(a.status); };
const dispatch = (f: F, key: string, named: { model?: string; effort?: string } = {}) => new Tickets(f.ledger).dispatch(`dispatch:${key}`, { title: 'task', goal: 'goal', repo: f.repo, worker: 'hermes', threadId: 'thr-main', nodeId: 'mac', completion: [], ...named });
async function run(f: F, ticketId: string) {
  const e = present(f.effects().find((x) => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === ticketId));
  await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
  await waitFor(settled(f, ticketId), 15000);
}
const hermesWorker = (scene: string) => {
  const f = fixture(scene); f.workers.sandbox = false;
  f.workers.workers.hermes = { adapter: 'acp', agent: 'hermes', executable: 'hermes', model: null };
  return f;
};
const configSets = (f: F) => lines(f.log).filter((r) => r.method === 'session/set_config_option').map((r) => r.params as { configId: string; value: string }).map((p) => [p.configId, p.value]);
const pagePick = (f: F, model: string, effort: string | null) => f.ledger.db.prepare('INSERT INTO brain_picks(brain, model, effort, updated_at) VALUES (?,?,?,?)').run('hermes', model, effort, new Date().toISOString());

it('第三方工人：放开档接一张票，回的话成了报告，开工核实记下是哪家、不在沙盒', async () => {
  const f = hermesWorker('message:好');
  const t = dispatch(f, 'acp-run');
  await run(f, t.id);
  expect(last(f, t.id)?.status).toBe('completed');
  const init = JSON.parse(present(events(f, t.id).find((e) => e.kind === 'init_verified')).payload) as Record<string, unknown>;
  expect(init).toMatchObject({ sandbox: false, model: 'agent-default', effort: 'medium' });
  expect(events(f, t.id).map((e) => e.payload).join('\n')).toContain('好');
  expect(configSets(f)).toEqual([]);
});

it('Antigravity 连不上模型放弃时说「正常结束」：不算做完，接着原会话再来一次，还是连不上就交给元', async () => {
  const f = hermesWorker('message:⚠ There was a network issue connecting to the server, please try again.');
  const store = join(f.d, '.gemini/antigravity-cli/conversations'); mkdirSync(store, { recursive: true });
  const db = new Database(join(store, 'fake-session.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  db.prepare('INSERT INTO steps VALUES(3,17,?)').run(Buffer.from('There was a network issue connecting to the server, please try again. agent executor error: generating and executing: request failed: unexpected EOF'));
  db.close();
  present(f.workers.workers.hermes).agent = 'antigravity-acp';
  setSetting(f.ledger, 'brain.agents', [{ id: 'antigravity-acp', label: 'Antigravity', command: 'agy', args: [] }]); loadAgents(f.ledger.db);
  const t = dispatch(f, 'agy-gave-up');
  const rounds = () => f.ledger.db.prepare('SELECT id,status,error FROM assignments WHERE ticket_id=? ORDER BY rowid').all(t.id) as { id: string; status: string; error: string | null }[];
  const queued = () => f.effects().find((x) => ['start_assignment', 'resume'].includes(x.kind) && x.status === 'pending' && rounds().some((r) => x.payload.includes(r.id)));
  for (let n = 0; n < 2; n++) {
    const e = present(queued());
    await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    await waitFor(() => !!rounds()[n]?.error, 15000);
    expect(rounds()[n]?.status).not.toBe('completed');
  }
  expect(rounds().at(-1)?.error).toMatch(/^工人接回原会话还是连不上 agent-default，没再接/);
  expect(rounds()).toHaveLength(2);
  expect(queued()).toBeUndefined();
  expect((f.ledger.db.prepare('SELECT outcome FROM tickets WHERE id=?').get(t.id) as { outcome: string | null }).outcome).not.toBe('done');
});

it('第三方工人：沙盒档不接', async () => {
  const f = hermesWorker('message:好'); f.workers.sandbox = true;
  const t = dispatch(f, 'acp-sandbox');
  await run(f, t.id);
  expect(last(f, t.id)).toMatchObject({ status: 'failed', error: '这家工人只能在放开档用' });
  expect(lines(f.log).some((r) => r.method === 'session/prompt')).toBe(false);
});

it('模型页给这家挑的模型和档位，派工没点名时落到工人开工上', async () => {
  const f = hermesWorker('message:好'); pagePick(f, 'agent-pro', 'high');
  const t = dispatch(f, 'acp-page');
  await run(f, t.id);
  expect(configSets(f)).toEqual([['model', 'agent-pro'], ['reasoning', 'high']]);
  expect(JSON.parse(present(events(f, t.id).find((e) => e.kind === 'init_verified')).payload)).toMatchObject({ model: 'agent-pro', effort: 'high' });
});

it('派工点了别的模型：用点名的，不带模型页的档位', async () => {
  const f = hermesWorker('message:好'); pagePick(f, 'agent-pro', 'high');
  const t = dispatch(f, 'acp-named', { model: 'agent-default' });
  await run(f, t.id);
  expect(configSets(f)).toEqual([['model', 'agent-default']]);
});

it('档位回读和派的不一致就不开工', async () => {
  const f = hermesWorker('bad-effort'); pagePick(f, 'agent-pro', 'high');
  const t = dispatch(f, 'acp-bad');
  await run(f, t.id);
  expect(last(f, t.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('工人档位与派工不符') });
  expect(lines(f.log).some((r) => r.method === 'session/prompt')).toBe(false);
});

it('模型页连上一家就进工人表；它手上有活时断不开，活完了才断得开、工人跟着没了', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  writeFileSync(join(bin, 'hermes'), '#!/bin/sh\n'); chmodSync(join(bin, 'hermes'), 0o755);
  const found = scanAgents([bin]);
  const shelf: AgentShelf = { installed: () => [...found.keys()], rescan: () => {}, make: (id) => id === 'hermes' ? new ScriptedBrain(id, () => '好') : undefined,
    path: (id) => found.get(id), find: (c) => findIn([bin], c) };
  const f = yuanFixture({ agents: shelf });
  const live = testLive(f.config);
  const app = new Hono();
  mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live, security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const call = async (path: string, method: string) => { const r = await app.request(path, { method }); return { status: r.status, json: await r.json() as { error?: string } }; };

  expect((await call('/api/brain/agents/hermes/connect', 'POST')).status).toBe(200);
  expect(providerWorkers(f.yuan.chain.order(), [], 'claude').hermes).toMatchObject({ adapter: 'acp', agent: 'hermes' });

  const t = new Tickets(f.ledger).dispatch('dispatch:busy', { title: 'task', goal: 'goal', repo: f.dataDir, worker: 'hermes', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  expect(await call('/api/brain/agents/hermes', 'DELETE')).toMatchObject({ status: 409, json: { error: '它手上还有活' } });

  f.ledger.db.prepare("UPDATE assignments SET status='completed', ended_at=? WHERE ticket_id=?").run(new Date().toISOString(), t.id);
  expect((await call('/api/brain/agents/hermes', 'DELETE')).status).toBe(200);
  expect(providerWorkers(f.yuan.chain.order(), [], 'claude').hermes).toBeUndefined();
});

it('第三方工人：放开档它要写东西，批一次（allow_once），不批「总是」也不拒', async () => {
  const f = hermesWorker('permission');
  const t = dispatch(f, 'acp-permit');
  await run(f, t.id);
  const reply = lines(f.log).find((r) => r.id === 901 && !r.method);
  expect(reply?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
  expect(last(f, t.id)?.status).toBe('completed');
});

// 接着上一次的会话：它说支持 resume 就 resume，只支持 load 就 load，都不支持就开新的。
it.each([
  ['cap-resume', 'session/resume', 'old-session'],
  ['normal', 'session/load', 'old-session'],
  ['cap-none', 'session/new', 'fake-session'],
])('第三方工人带着上次的会话号：%s 走 %s', async (scene, method, sessionId) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-acp-')); const log = join(dir, 'rpc.jsonl'); const seen: string[] = [];
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: dir }, command: { command: process.execPath, args: [fakeFile, scene, log] }, startupTimeoutMs: 20_000 });
  const handle = await adapter.start({ adapter: 'acp', agent: 'hermes', env: {}, cwd: dir, executable: process.execPath, prompt: '接着干', externalId: 'old-session',
    onSpawn: () => {}, onSession: (id) => seen.push(id), onEvent: () => {}, onPermission: () => ({ allow: true, reason: '' }) });
  await handle.result;
  expect(lines(log).filter((r) => r.method).map((r) => r.method)).toEqual(['initialize', method, 'session/prompt']);
  expect(seen).toEqual([sessionId]);
  rmSync(dir, { recursive: true, force: true });
});

// 第三方工人自己的读文件工具只认工作目录：它说支持附加目录，就把 workspace、桌面、文稿、下载里存在的交给它。
const startThird = async (scene: string, externalId?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-acp-')); const log = join(dir, 'rpc.jsonl');
  const home = join(dir, 'home'); mkdirSync(join(home, 'Desktop'), { recursive: true });
  const dataDir = join(dir, 'data'); mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: home }, dataDir, command: { command: process.execPath, args: [fakeFile, scene, log] }, startupTimeoutMs: 20_000 });
  const handle = await adapter.start({ adapter: 'acp', agent: 'hermes', env: { HOME: home }, cwd: dir, executable: process.execPath, prompt: '干', ...(externalId && { externalId }),
    onSpawn: () => {}, onSession: () => {}, onEvent: () => {}, onPermission: () => ({ allow: true, reason: '' }) });
  await handle.result;
  const params = lines(log).find((r) => ['session/new', 'session/resume', 'session/load'].includes(r.method as string))?.params as Record<string, unknown>;
  const dirs = [join(dataDir, 'workspace'), join(home, 'Desktop')].map((d) => realpathSync(d));
  rmSync(dir, { recursive: true, force: true });
  return { params, dirs };
};

it('第三方工人说支持附加目录：开新会话时带上存在的 workspace 和桌面，没有的文稿、下载不带', async () => {
  const { params, dirs } = await startThird('cap-dirs');
  expect(params.additionalDirectories).toEqual(dirs);
});

it('第三方工人没说支持附加目录：不带这个字段', async () => {
  const { params } = await startThird('cap-none');
  expect(params).not.toHaveProperty('additionalDirectories');
});

it('第三方工人接着旧会话（load）：附加目录照样带', async () => {
  const { params, dirs } = await startThird('cap-dirs', 'old-session');
  expect(params).toMatchObject({ sessionId: 'old-session', additionalDirectories: dirs });
});
