import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Effect, TakeoverResponse, WorkerResult, WorkerStart } from '@yuan/shared';
import { judgeStep, stagePlans, writePlan, type PlanDeps } from '../src/agent/plans.ts';
import { stepPrepare } from '../src/agent/tools/plans.ts';
import { dispatchBlocks, dispatchPrep, taskTools, type PinnedWorker } from '../src/agent/tools/tasks.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { reconcileLedger } from '../src/ledger/reconcile.ts';
import { selfSwitch } from '../src/ledger/worker-quota.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { setMemoryPick } from '../src/memory/llm.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { createPairCode } from '../src/pairing.ts';
import { loadAgents } from '../src/agent/brain/catalog.ts';
import { setSetting } from '../src/settings/store.ts';
import { codexHome } from '../src/workers/codex.ts';
import { parseWorkerQuota, WorkerQuotaError } from '../src/workers/quota.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

// 工人停了由水平相近的顶上：进程内假工人记下实际开工的型号；元走 dispatch_task / takeover_task，看板走 HTTP。
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

type Model = { id: string; label: string; efforts: string[] };
const models = (...ids: string[]): Model[] => ids.map((id) => ({ id, label: id, efforts: id === 'gpt-6-astra' ? ['high'] : [] }));
// Codex 和 Antigravity 是真实的型号表：Antigravity 也转卖 Claude 的 Opus、Sonnet。
const CATALOG: Record<string, Model[]> = {
  claude: models('claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-haiku-4-5'),
  antigravity: models('gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5', 'claude-sonnet-5-5'),
  codex: models('gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'),
  hermes: models('hermes-4'),
  sub: [{ id: 'm1', label: 'GPT Astra', efforts: [] }],
};
const DEFAULT: Record<string, string> = { 'claude-agent-acp': 'claude-opus-5-6', 'codex-acp': 'gpt-6.1-sol', 'antigravity-acp': 'gemini-4-neon', hermes: 'hermes-4' };
const RAW = "You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai)";

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-peers-')); initDataDir(d);
  // 第三方 agent 只认装没装：放两个空壳命令。
  const bin = join(d, '.local', 'bin'); mkdirSync(bin, { recursive: true });
  for (const name of ['agy', 'hermes']) { writeFileSync(join(bin, name), '#!/bin/sh\n'); chmodSync(join(bin, name), 0o755); }
  mkdirSync(codexHome(d), { recursive: true }); writeFileSync(join(codexHome(d), 'auth.json'), '{}');
  const env = { HOME: d, PATH: process.env.PATH };
  // 模型页次序故意和同档次序错开：Antigravity(neon) 排在 Codex(astra) 前面。
  const workers = testWorkers({
    claude: { adapter: 'claude-agent-acp', executable: process.execPath },
    antigravity: { adapter: 'acp', agent: 'antigravity-acp', executable: 'agy', model: null },
    codex: { adapter: 'codex-acp', executable: 'bundled' },
    hermes: { adapter: 'acp', agent: 'hermes', executable: 'hermes', model: null },
    sub: { adapter: 'yuan-agent', executable: 'bundled', model: 'm1' },
  });
  const cat = { peek: (w: string) => CATALOG[w] ?? [], load: async () => {}, replace: () => {} };
  const apiModels = () => [{ id: 'm1', label: 'GPT Astra', spec: {} as never }];
  let ledger = new Ledger(d); let tickets = new Tickets(ledger);
  // 模型页从登记处装的 Antigravity，命令是上面的空壳。
  setSetting(ledger, 'brain.agents', [{ id: 'antigravity-acp', label: 'Antigravity', command: 'agy', args: [] }]); loadAgents(ledger.db);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = []; const rejects: ((e: Error) => void)[] = [];
  const makeRunner = () => new WorkerRunner({ ledger, dataDir: d, workers, env, apiModels, catalogs: () => cat, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session');
    input.onEvent('init_verified', { model: input.model ?? DEFAULT[input.agent ?? input.adapter as string] });
    let done!: (r: WorkerResult) => void;
    const result = new Promise<WorkerResult>((resolve, reject) => { done = resolve; results.push(resolve); rejects.push(reject); });
    return { pid: 0, command: 'fake', result, cancel: async () => { done({ stopReason: 'cancelled', lastMessage: '' }); }, kill: async () => {} };
  } } });
  let runner = makeRunner();

  const config = testConfig(d, 'http://127.0.0.1:1'); config.models.router = null;
  const hub = new StreamHub();
  const yuan = new Yuan({ dataDir: d, ledger, config, writer, env, workers, emit: (e) => hub.publish(e) });
  vi.spyOn(yuan.catalogs, 'peek').mockImplementation(cat.peek);
  vi.spyOn(yuan.catalogs, 'load').mockImplementation(cat.load);
  const app = createHttpApp({ dataDir: d, config, ledger, writer, yuan, hub, port: () => 8765 });
  let cookie = '';
  const req = (path: string, body?: unknown) => app.request(`http://yuan.localhost:8765${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json', Cookie: cookie },
    ...body !== undefined && { body: JSON.stringify(body) },
  });
  const auth = async () => { cookie = present((await req('/api/pair', { code: createPairCode(d).code })).headers.get('set-cookie')).split(';')[0] ?? ''; };

  const status = { env, apiModels, catalogs: cat };
  let turn = 0; const ids = new Set<string>();
  const owner: { pin?: PinnedWorker; bot?: string; self?: true } = {};
  const tool = (name: string) => present(taskTools({ status, catalogs: cat, pin: () => owner.pin, defaultWorker: () => owner.bot, selfSwitch: () => owner.self ? tickets.list().map((t) => t.id).filter((id) => selfSwitch(ledger, id)) : null, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `peer:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {} }).find((t) => t.name === name));
  const dispatch = async (args: Record<string, unknown> = {}) => {
    const r = (await tool('dispatch_task').execute('d', { title: `活 ${turn}`, goal: 'g', ...args })).details as { ok: boolean; ticket_id: string; worker: string; model?: string; text: string };
    expect(r).toMatchObject({ ok: true }); ids.add(r.ticket_id); return r;
  };
  const takeover = async (args: Record<string, unknown>) => { const r = (await tool('takeover_task').execute('t', args)).details as { ok: boolean; ticket_id: string; code?: string }; if (r.ok) ids.add(r.ticket_id); return r; };
  const execute = async (kind: Effect['kind']) => {
    const e = present(ledger.db.prepare("SELECT * FROM effects WHERE kind=? AND status='pending' ORDER BY rowid LIMIT 1").get(kind) as Effect | undefined);
    await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
  };
  const start = async () => { const before = inputs.length; await execute('start_assignment'); expect(inputs).toHaveLength(before + 1); return present(inputs.at(-1)); };
  const hitQuota = async (id: string, quota = present(parseWorkerQuota(RAW) ?? undefined)) => { present(rejects.at(-1))(new WorkerQuotaError(quota)); await waitFor(() => tickets.get(id)?.status === 'waiting_user'); };
  const finish = async (id: string, stopReason = 'end_turn') => { present(results.at(-1))({ stopReason, lastMessage: '' }); await waitFor(() => tickets.get(id)?.status === 'ended'); };
  /** 让这个工人撞额度停下：派它一单、开工、额度用完。 */
  const stop = async (worker: string, model?: string) => {
    const r = await dispatch({ title: `停 ${worker}`, worker, ...model && { model } });
    await start(); await hitQuota(r.ticket_id); return r.ticket_id;
  };
  /** 派一单并开工，返回实际开工收到的东西。 */
  const run = async (args: Record<string, unknown> = {}) => {
    const r = await dispatch(args); const input = await start();
    return { worker: present(tickets.latest(r.ticket_id)).worker, model: input.model ?? null, effort: input.effort ?? null, reply: r };
  };
  const blocks = () => dispatchBlocks({ ledger, workers, status, catalogs: cat }).find((b) => b.name === '工人')?.text ?? '';
  const restart = async () => {
    await runner.close(); ledger.close();
    // 元还握着旧账本（真 core 是整个进程重启）：别让它再从关掉的账本里查东西。
    setMemoryPick(config, async () => undefined);
    ledger = new Ledger(d); tickets = new Tickets(ledger); runner = makeRunner();
  };
  cleanup.push(async () => {
    hub.close(); await runner.close(); await yuan.close(); ledger.close();
    for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true });
    rmSync(d, { recursive: true, force: true });
  });
  return { d, workers, tool, owner, config, status, ids, req, auth, dispatch, takeover, execute, start, hitQuota, finish, stop, run, blocks, restart,
    get ledger() { return ledger; }, get tickets() { return tickets; }, get runner() { return runner; } };
}

it('Opus 停了由 Codex 的 Astra 顶，不换成 Antigravity 转卖的 Opus；Codex 也停了由它的 neon 顶', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6');
  const first = await f.run();
  expect(first).toMatchObject({ worker: 'codex', model: 'gpt-6-astra' });
  expect(first.reply).toMatchObject({ model: 'gpt-6-astra' }); expect(first.reply.text).toContain('派给 codex，用 gpt-6-astra');
  await f.stop('codex', 'gpt-6-astra');
  expect(await f.run()).toMatchObject({ worker: 'antigravity', model: 'gemini-4-neon' });
});

it('Sonnet 停了由 helium 顶，helium 也停了由 sol 顶；先后按同档次序，不按模型页', async () => {
  const f = fixture();
  const { claude, codex, antigravity } = f.workers.workers;
  f.workers.workers = { claude: present(claude), codex: present(codex), antigravity: present(antigravity) };
  await f.stop('claude', 'claude-sonnet-5-6');
  expect(await f.run()).toMatchObject({ worker: 'antigravity', model: 'gemini-helium' });
  await f.stop('antigravity', 'gemini-helium');
  expect(await f.run()).toMatchObject({ worker: 'codex', model: 'gpt-6.1-sol' });
});

it('反过来 astra 停了由 opus 顶（专岗定的是 codex）', async () => {
  const f = fixture(); await f.stop('codex', 'gpt-6-astra'); f.owner.bot = 'codex';
  expect(await f.run()).toMatchObject({ worker: 'claude', model: 'claude-opus-5-6' });
});

it('模型页给那家挑的就是同档：用它，连档位一起；挑的是转卖的 Opus 不算', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6');
  const pick = f.ledger.db.prepare("INSERT OR REPLACE INTO brain_picks(brain,model,effort,updated_at) VALUES(?,?,?,'2026-12-29')");
  pick.run('codex', 'gpt-6-astra', 'high'); pick.run('antigravity-acp', 'claude-opus-5-5', null);
  expect(await f.run()).toMatchObject({ worker: 'codex', model: 'gpt-6-astra', effort: 'high' });
  await f.stop('codex', 'gpt-6-astra');
  expect(await f.run()).toMatchObject({ worker: 'antigravity', model: 'gemini-4-neon' });
});

it('同档都停了：照旧取模型页下一个能派的，不带型号；haiku 停了本来就没有同档', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6'); await f.stop('codex', 'gpt-6-astra'); await f.stop('antigravity', 'gemini-4-neon');
  expect(await f.run()).toMatchObject({ worker: 'hermes', model: null });
  const g = fixture(); await g.stop('claude', 'claude-haiku-4-5');
  expect(await g.run()).toMatchObject({ worker: 'antigravity', model: null });
});

it('按量付费的子 agent 型号名对得上也不算同档', async () => {
  const f = fixture();
  const { claude, hermes, sub } = f.workers.workers;
  f.workers.workers = { claude: present(claude), hermes: present(hermes), sub: present(sub) };
  await f.stop('claude', 'claude-opus-5-6');
  expect(await f.run()).toMatchObject({ worker: 'hermes', model: null });
});

it('排第一的没停就用它，不换型号；主人 @ 点名的停了也不替换', async () => {
  const f = fixture();
  expect(await f.run()).toMatchObject({ worker: 'claude', model: null });
  await f.stop('claude', 'claude-opus-5-6');
  f.owner.pin = { worker: 'claude' };
  expect(await f.run({ worker: 'codex' })).toMatchObject({ worker: 'claude', model: null });
});

it('专岗默认的工人停了又没有同档：仍用它', async () => {
  const f = fixture(); await f.stop('claude', 'claude-haiku-4-5'); f.owner.bot = 'claude';
  expect(await f.run()).toMatchObject({ worker: 'claude', model: null });
});

it('「工人」块：停了的那行写出水平相近的是谁、用哪个型号，没停的不写', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6');
  const line = (name: string) => present(f.blocks().split('\n').find((l) => l.startsWith(`- ${name}：`)));
  expect(line('claude')).toContain('停了，水平相近的：codex 用 gpt-6-astra');
  expect(line('codex')).not.toContain('水平相近');
  await f.stop('codex', 'gpt-6-astra'); await f.stop('antigravity', 'gemini-4-neon');
  expect(line('claude')).not.toContain('水平相近');
});

it('「最近怎么派的」：标题 → 工人 型号，主人点名的标出来；专岗内部派的和接手票不算，没有票就不出这段', async () => {
  const f = fixture();
  expect(f.blocks()).not.toContain('最近怎么派的');
  const earlier = (await f.run({ title: '重名', worker: 'antigravity' })).reply.ticket_id;
  await f.run({ title: '重名', worker: 'claude', model: 'claude-sonnet-5-6', apart_from: [earlier] });
  f.owner.pin = { worker: 'codex', model: 'gpt-6-astra' };
  const failed = (await f.run({ title: '一张标题特别特别特别特别特别特别特别特别长的那张票子' })).reply.ticket_id;
  await f.finish(failed, 'max_tokens'); delete f.owner.pin;
  expect(await f.takeover({ ticket_id: failed, worker: 'hermes' })).toMatchObject({ ok: true });
  f.tickets.dispatch('dispatch:bot-inner', { title: '专岗内部的', goal: 'g', worker: 'claude', threadId: 'thr-main', nodeId: 'mac', taskDir: join(f.d, 'inner'), forTicket: 'tkt-bot' });
  expect(present(f.blocks().split('最近怎么派的：\n')[1]).split('\n')).toEqual([
    '- 一张标题特别特别特别特别特别特别特别特别长的那张… → codex gpt-6-astra（主人点名）',
    '- 重名 → claude claude-sonnet-5-6',
  ]);
});

it('额度卡：同档排最前；在卡上换过去，开工用同档型号', async () => {
  const f = fixture(); await f.auth();
  const id = await f.stop('claude', 'claude-opus-5-6');
  const a = present(f.tickets.latest(id)).id;
  const card = f.ledger.db.prepare('SELECT body FROM inbox_items WHERE id=?').get(`worker-quota:${a}`) as { body: string };
  expect((JSON.parse(card.body) as { workers: string[] }).workers).toEqual(['codex', 'antigravity', 'hermes', 'sub']);
  expect((await f.req(`/api/inbox/worker-quota:${a}/quota`, { choice: 'switch', worker: 'codex' })).status).toBe(200);
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('看板换人菜单：同档的排第一，推荐理由写着水平相近；选它开工用同档型号', async () => {
  const f = fixture(); await f.auth();
  const id = await f.stop('claude', 'claude-opus-5-6');
  const choices = await (await f.req(`/api/tasks/${id}/takeover`)).json() as TakeoverResponse;
  expect(choices.options[0]).toMatchObject({ worker: 'codex', recommended: true, why: expect.stringContaining('gpt-6-astra 和 claude-opus-5-6 水平相近') });
  expect((await f.req(`/api/tasks/${id}/takeover`, { worker: 'codex' })).status).toBe(202);
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('在跑的单换人：先停稳，新工人用同档型号', async () => {
  const f = fixture(); await f.auth();
  const { ticket_id: id } = await f.dispatch({ worker: 'claude', model: 'claude-sonnet-5-6' }); await f.start();
  expect((await f.req(`/api/tasks/${id}/takeover`, { worker: 'codex' })).status).toBe(202);
  await f.execute('send_cancel');
  await waitFor(() => f.tickets.latest(id)?.worker === 'codex');
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6.1-sol' });
});

it('换人途中 core 重启：对账换过去以后仍是同档型号', async () => {
  const f = fixture(); await f.auth();
  const { ticket_id: id } = await f.dispatch({ worker: 'claude', model: 'claude-opus-5-6' }); await f.start();
  expect((await f.req(`/api/tasks/${id}/takeover`, { worker: 'codex' })).status).toBe(202);
  await f.restart();
  reconcileLedger({ ledger: f.ledger, notify: f.runner.report, canSwitch: f.runner.canSwitch, confirmExit: () => true });
  expect(f.tickets.latest(id)?.worker).toBe('codex');
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('没做成的单接手：看板换人和元不点名接手，新票开工都用同档型号', async () => {
  const f = fixture(); await f.auth();
  const failed = async () => { const { ticket_id: id } = await f.dispatch({ worker: 'claude', model: 'claude-opus-5-6' }); await f.start(); await f.finish(id, 'max_tokens'); return id; };
  const a = await failed();
  expect((await f.req(`/api/tasks/${a}/takeover`, { worker: 'antigravity' })).status).toBe(202);
  expect(await f.start()).toMatchObject({ agent: 'antigravity-acp', model: 'gemini-4-neon' });
  const b = await failed();
  const r = await f.takeover({ ticket_id: b });
  expect(r.ticket_id).not.toBe(b);
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('主人接手时点名型号照他的；只点型号不点工人、型号那家没有，都不换', async () => {
  const f = fixture(); const id = await f.stop('claude', 'claude-opus-5-6');
  expect(await f.takeover({ ticket_id: id, model: 'gpt-6.1-sol' })).toMatchObject({ ok: false, code: 'worker_required' });
  expect(await f.takeover({ ticket_id: id, worker: 'codex', model: 'nope' })).toMatchObject({ ok: false });
  expect(f.tickets.latest(id)?.worker).toBe('claude');
  expect(await f.takeover({ ticket_id: id, worker: 'codex', model: 'gpt-6.1-sol' })).toMatchObject({ ok: true, ticket_id: id });
  expect(await f.start()).toMatchObject({ model: 'gpt-6.1-sol' });
});

it('换回头一个接活的工人：用派工时原来的型号', async () => {
  const f = fixture(); await f.auth();
  const id = await f.stop('claude', 'claude-fable-5-2');
  expect((await f.req(`/api/tasks/${id}/takeover`, { worker: 'codex' })).status).toBe(202);
  expect(await f.start()).toMatchObject({ model: 'gpt-6-astra' });
  await f.hitQuota(id);
  expect((await f.req(`/api/tasks/${id}/takeover`, { worker: 'claude' })).status).toBe(202);
  expect(await f.start()).toMatchObject({ adapter: 'claude-agent-acp', model: 'claude-fable-5-2' });
});

/** 一步的清单，派给 claude 的 opus。 */
function onePlan(f: ReturnType<typeof fixture>) {
  const deps: PlanDeps = { tickets: f.tickets, prepare: stepPrepare(dispatchPrep({ ledger: f.ledger, workers: f.workers, status: f.status, dataDir: f.d, deviceId: 'mac', via: () => 'web', timezone: f.config.timezone, catalogs: null })) };
  const r = writePlan(f.ledger, 'write', { id: 'turn-plan', threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' },
    { title: '清单', steps: [{ key: 'one', title: '第一步', expect: '交产物', worker: 'claude', model: 'claude-opus-5-6' }] }, deps);
  if (!r.ok) throw new Error(r.code);
  const id = present(r.plan.steps[0]?.ticket_id); f.ids.add(id);
  const judge = (verdict: 'redo' | 'stop') => { stagePlans(f.ledger, deps); expect(judgeStep(f.ledger, `judge:${verdict}`, { planId: r.plan.id, key: 'one', verdict, note: '再看看' }, deps)).toMatchObject({ ok: true }); };
  const stepTicket = () => { const t = (f.ledger.db.prepare('SELECT ticket_id FROM plan_steps WHERE plan_id=?').get(r.plan.id) as { ticket_id: string }).ticket_id; f.ids.add(t); return t; };
  return { plan: r.plan.id, id, judge, stepTicket };
}

it('清单恢复：停的那步由同档接手，开工用同档型号', async () => {
  const f = fixture(); await f.auth();
  const p = onePlan(f); await f.start(); await f.finish(p.id, 'max_tokens'); p.judge('stop');
  expect((await f.req(`/api/plans/${p.plan}/resume`, {})).status).toBeLessThan(300);
  expect(p.stepTicket()).not.toBe(p.id);
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('清单某步换过人，打回重做还给换上来的那个，型号不退回这一步原来写的', async () => {
  const f = fixture();
  const p = onePlan(f); await f.start(); await f.hitQuota(p.id);
  expect(await f.takeover({ ticket_id: p.id, worker: 'codex' })).toMatchObject({ ok: true });
  await f.start(); await f.finish(p.id); p.judge('redo');
  expect(p.stepTicket()).not.toBe(p.id);
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
});

it('换人菜单：同档的全部排在别的前面，不按模型页', async () => {
  const f = fixture(); await f.auth();
  const { claude, hermes, antigravity, codex } = f.workers.workers;
  f.workers.workers = { claude: present(claude), hermes: present(hermes), antigravity: present(antigravity), codex: present(codex) };
  const id = await f.stop('claude', 'claude-opus-5-6');
  const choices = await (await f.req(`/api/tasks/${id}/takeover`)).json() as TakeoverResponse;
  expect(choices.options.map((o) => o.worker)).toEqual(['codex', 'antigravity', 'hermes']);
});

it('主人 @ 的工人和元传的不一样：元传的型号一起丢掉；一样就保留', async () => {
  const f = fixture(); f.owner.pin = { worker: 'claude' };
  const other = await f.run({ worker: 'codex', model: 'gpt-6-astra' });
  expect(other).toMatchObject({ worker: 'claude', model: null });
  const mandate = (id: string) => JSON.parse(present(f.tickets.get(id)).mandate) as Record<string, unknown>;
  expect(mandate(other.reply.ticket_id)).not.toHaveProperty('model');
  const same = await f.run({ worker: 'claude', model: 'claude-sonnet-5-6' });
  expect(same).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-6' });
  expect(mandate(same.reply.ticket_id)).toMatchObject({ model: 'claude-sonnet-5-6' });
});

/** 模型页次序 claude、hermes、antigravity、codex：Antigravity 被跳过时，下一个能派的不会又是它。 */
function hermesFirst() {
  const f = fixture();
  const { claude, hermes, antigravity, codex } = f.workers.workers;
  f.workers.workers = { claude: present(claude), hermes: present(hermes), antigravity: present(antigravity), codex: present(codex) };
  return f;
}

it.each([
  ['Gemini 那组用完：不顶 neon', 'Gemini Models/10080', { worker: 'hermes', model: null }],
  ['只有 Claude 和 GPT 那组用完：照样顶 gemini-4-neon', 'Claude and GPT models/10080', { worker: 'antigravity', model: 'gemini-4-neon' }],
])('顶上看顶上去那个型号的额度，%s', async (_name, full, want) => {
  const f = hermesFirst(); await f.stop('claude', 'claude-opus-5-6'); await f.stop('codex', 'gpt-6-astra');
  for (const window of ['Gemini Models/10080', 'Claude and GPT models/10080']) {
    quotaSample(f.ledger, { who: 'brain:antigravity-acp', window, windowMins: 10080, usedPct: window === full ? 100 : 10, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() });
  }
  expect(await f.run()).toMatchObject(want);
});

it('余额用完的工人不顶上，同档都停了往下挑也跳过它', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6'); await f.stop('codex', 'gpt-6-astra');
  const { ticket_id: id } = await f.dispatch({ worker: 'antigravity', model: 'gemini-4-neon' }); await f.start();
  await f.hitQuota(id, { raw: '402 Insufficient Balance', reset_text: null, message: '模型账户余额不足' });
  expect(await f.run()).toMatchObject({ worker: 'hermes', model: null });
});

it('元传了额度用完的工人：不派，原因里写着水平相近的是谁、用哪个型号', async () => {
  const f = fixture(); await f.stop('claude', 'claude-opus-5-6');
  const before = f.tickets.list().length;
  const r = (await f.tool('dispatch_task').execute('d', { title: '查资料', goal: 'g', worker: 'claude' })).details as { ok: boolean; code: string; reason: string };
  expect(r).toMatchObject({ ok: false, code: 'worker_blocked' });
  expect(r.reason).toContain('先换水平相近的：codex 用 gpt-6-astra');
  expect(f.tickets.list()).toHaveLength(before);
});

it('换人以后「最近怎么派的」：元自己换的（开工用同档型号）仍写原来那个、不标；主人换的写换上来的那个、标主人点名', async () => {
  const f = fixture();
  const own = await f.dispatch({ title: '元自己换的', worker: 'claude', model: 'claude-opus-5-6' }); await f.start(); await f.hitQuota(own.ticket_id);
  f.owner.self = true;
  expect(await f.takeover({ ticket_id: own.ticket_id, worker: 'codex' })).toMatchObject({ ok: true, ticket_id: own.ticket_id });
  delete f.owner.self;
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6-astra' });
  const his = await f.dispatch({ title: '主人换的', worker: 'antigravity', model: 'gemini-helium' }); await f.start(); await f.hitQuota(his.ticket_id);
  expect(await f.takeover({ ticket_id: his.ticket_id, worker: 'codex' })).toMatchObject({ ok: true });
  expect(await f.start()).toMatchObject({ adapter: 'codex-acp', model: 'gpt-6.1-sol' });
  expect(present(f.blocks().split('最近怎么派的：\n')[1]).split('\n')).toEqual([
    '- 主人换的 → codex gpt-6.1-sol（主人点名）',
    '- 元自己换的 → claude claude-opus-5-6',
  ]);
});
