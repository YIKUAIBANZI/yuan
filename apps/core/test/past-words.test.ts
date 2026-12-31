// 开工前元自己翻主人以前说过的话带给工人：他不用每次重说一遍规矩。
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { EffectDispatcher } from '../src/ledger/effects.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { computeForgetScope } from '../src/memory/forget.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { buildPack } from '../src/workers/brief.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { createGate } from './fakes/fake-llm.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const words = { text: '{"queries":["海报 配色 渐变"]}' };
const picks = (...list: { id: string; quote: string; why: string }[]) => ({ text: JSON.stringify({ picks: list }) });
const HEADING = '主人以前说过';

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-past-words-')));
  const fake = startInProcessFakeLLM();
  const config = testConfig(d, fake.baseUrl);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: config.timezone });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const inputs: WorkerStart[] = [];
  // 跑起来之后才有：唤醒回调要先交给 runner。
  const wake: { current?: EffectDispatcher } = {};
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, config, env: { PATH: process.env.PATH, HOME: d, YUAN_TEST_KEY: 'fake' }, emit: () => {}, wakeEffects: () => wake.current?.kick(), wakeRouter: () => {}, cancelGraceMs: 10, confirmExit: () => true,
    adapter: { start: async (input) => {
      inputs.push(input); input.onSpawn(0, 'fake'); input.onSession(`fake-session-${inputs.length}`); input.onEvent('init_verified', {});
      let stop = () => {};
      const result = new Promise<WorkerResult>((resolve) => { stop = () => resolve({ stopReason: 'cancelled', lastMessage: '' }); });
      return { pid: 0, command: 'fake', result, cancel: async () => stop(), kill: async () => stop() };
    } } });
  const dispatcher = new EffectDispatcher({ ledger, execute: (e) => runner.execute(e) });
  wake.current = dispatcher;
  const made: string[] = [];
  cleanup.push(async () => {
    await dispatcher.close(); await runner.close(); ledger.close(); await fake.close();
    for (const id of made) rmSync(ticketTmpPath(id), { recursive: true, force: true });
    rmSync(d, { recursive: true, force: true });
  });
  /** 主人说一句并据此派一单；from 为空就是内部单。 */
  const dispatch = (title: string, from?: string) => {
    const src = from === undefined ? undefined : writer.user(from);
    const ticket = tickets.dispatch(`op-${made.length}`, { title, goal: title, taskDir: realpathSync(mkdtempSync(join(d, 'task-'))), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac',
      srcEventIds: src ? [src.event_id] : [], brief: JSON.stringify(buildPack({ ownerTexts: src ? [src.text] : [], preferences: '', taste: '', repoNotes: '', sops: [] })) });
    made.push(ticket.id);
    return ticket.id;
  };
  const startEffect = () => present(ledger.db.prepare("SELECT * FROM effects WHERE kind='start_assignment' ORDER BY rowid LIMIT 1").get() as Effect | undefined);
  const started = async () => { dispatcher.kick(); await waitFor(() => inputs.length > 0); return present(inputs[0]).prompt; };
  const pack = (id: string) => JSON.parse((ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(id) as { brief: string }).brief) as { past?: { event_id: string; line: string }[] };
  const log = () => readdirSync(join(d, 'logs')).map((n) => readFileSync(join(d, 'logs', n), 'utf8')).join('');
  return { d, fake, ledger, tickets, writer, dispatcher, inputs, dispatch, startEffect, started, pack, log };
}

it('开工前问两次模型，工人的任务书里带上主人的原话和用法', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  f.fake.plan.push(words, picks({ id: '1', quote: '紫色渐变太俗了', why: '海报别用紫色渐变' }));
  f.dispatch('做海报', '帮我做张活动海报');
  const prompt = await f.started();
  expect(f.fake.requests).toHaveLength(2);
  expect(prompt).toContain(HEADING);
  expect(prompt).toContain('紫色渐变太俗了');
  expect(prompt).toContain('海报别用紫色渐变');
});

it('翻旧话时不占尝试次数，也不堵别的单', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  const gate = createGate();
  f.fake.plan.push({ ...words, gate }, picks());
  f.dispatch('做海报', '帮我做张活动海报');
  await f.dispatcher.runOnce();
  expect(f.startEffect()).toMatchObject({ status: 'pending', attempts: 0 });
  f.dispatch('内部整理');
  await f.dispatcher.runOnce();
  expect(f.inputs).toHaveLength(1);
  expect(f.inputs[0]?.prompt).toContain('内部整理');
  gate.release();
  f.dispatcher.kick();
  await waitFor(() => f.inputs.length === 2);
  expect(f.inputs[1]?.prompt).toContain('做海报');
});

it('模型抄的话和原话对不上，那条不进任务书', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  f.writer.user('海报上的字要大');
  f.fake.plan.push(words, picks({ id: '1', quote: '紫色渐变很好看', why: '多用渐变' }, { id: '1', quote: '紫色渐变太俗了', why: '别用紫色渐变' }));
  f.dispatch('做海报', '帮我做张活动海报');
  const prompt = await f.started();
  expect(prompt).toContain('别用紫色渐变');
  expect(prompt).not.toContain('很好看');
  expect(prompt).not.toContain('多用渐变');
});

it.each([
  ['写搜索词时服务商报错', [{ status: 500 }]],
  ['写搜索词时格式不对', [{ text: '我觉得可以搜海报' }]],
  ['挑的时候服务商报错', [words, { status: 500 }]],
  ['挑的时候格式不对', [words, { text: '{"picks":"没有"}' }]],
])('模型没答上（%s）：照常开工，任务书没有那一段，日志记下', async (_name, plan) => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  f.fake.plan.push(...plan);
  f.dispatch('做海报', '帮我做张活动海报');
  const prompt = await f.started();
  expect(f.fake.requests).toHaveLength(plan.length);
  expect(prompt).toContain('帮我做张活动海报');
  expect(prompt).not.toContain(HEADING);
  expect(f.log()).toContain('past_words_failed');
});

it('没有更早的主人原话：不问模型，直接开工', async () => {
  const f = fixture();
  f.writer.assistant('海报我建议用渐变', 'turn-0', ['evt-x']);
  f.writer.user('定时提示：看看海报渐变的新闻', 'thr-main', 'schedule:daily');
  f.dispatch('做海报', '帮我做张活动海报');
  const prompt = await f.started();
  expect(f.fake.requests).toHaveLength(0);
  expect(prompt).not.toContain(HEADING);
});

it('内部单没有来话：不问模型，当场开工', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  f.dispatch('内部整理');
  await f.dispatcher.runOnce();
  expect(f.inputs).toHaveLength(1);
  expect(f.fake.requests).toHaveLength(0);
});

it('翻的时候主人停掉这单：不会开工', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  const gate = createGate();
  f.fake.plan.push({ ...words, gate }, picks({ id: '1', quote: '紫色渐变太俗了', why: '别用紫色渐变' }));
  const id = f.dispatch('做海报', '帮我做张活动海报');
  await f.dispatcher.runOnce();
  f.tickets.cancel('stop-1', id);
  f.dispatcher.kick();
  await waitFor(() => f.tickets.latest(id)?.status === 'stopped');
  gate.release();
  await waitFor(() => f.startEffect().status === 'done');
  expect(f.inputs).toHaveLength(0);
  expect(f.tickets.get(id)).toMatchObject({ status: 'ended', outcome: 'cancelled' });
});

it('忘掉一句带进了任务书的旧话，那张单也在忘掉范围里', async () => {
  const f = fixture();
  const old = f.writer.user('我对香菜过敏，订餐时让店家别放绿色的叶子');
  f.fake.plan.push({ text: '{"queries":["订餐 店家"]}' }, picks({ id: '1', quote: '订餐时让店家别放绿色的叶子', why: '订单备注写上' }));
  const id = f.dispatch('订午饭', '帮我订个午饭');
  await f.started();
  // 带进任务书的片段本身不含关键词，只能靠出处认出来。
  expect(f.pack(id).past).toEqual([{ event_id: old.event_id, line: expect.not.stringContaining('香菜') }]);
  const scope = computeForgetScope(f.d, f.ledger, ['香菜'], f.writer.heldoutDir);
  expect(scope.mandates.map((m) => m.id)).toEqual([id]);
});

it('翻的时候忘掉了话：挑中的作废，重翻一遍再开工', async () => {
  const f = fixture();
  f.writer.user('上回那张海报的紫色渐变太俗了');
  const gate = createGate();
  f.fake.plan.push(words, { ...picks({ id: '1', quote: '紫色渐变太俗了', why: '别用紫色渐变' }), gate }, words, picks());
  f.dispatch('做海报', '帮我做张活动海报');
  await f.dispatcher.runOnce();
  await waitFor(() => f.fake.requests.length === 2);
  f.ledger.db.prepare("INSERT INTO forget_proposals(id,turn_id,terms_json,scope_json,digest,status,created_at) VALUES('forget-1','turn-1','[]','{}','x','executed',?)").run(new Date().toISOString());
  gate.release();
  const prompt = await f.started();
  expect(f.fake.requests).toHaveLength(4);
  expect(prompt).not.toContain('紫色渐变');
});
