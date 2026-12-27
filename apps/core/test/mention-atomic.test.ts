import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainProvider } from '../src/agent/brain/types.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import { reconcile } from '../src/agent/reconcile.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { insertBot } from '../src/bots/store.ts';
import { dispatchMessage, type CommandDispatchDeps } from '../src/commands/dispatch.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { connectProviders, testConfig, testLive, testWorkers } from './helpers.ts';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const brain: BrainProvider = {
  id: 'antigravity',
  detect: async () => ({ ok: true }),
  health: async () => ({ ok: true }),
  listModels: async () => [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
  availableCommands: () => [],
  close: async () => {},
  startTurn: () => ({ steer: () => {}, abort: () => {}, done: Promise.resolve({ status: 'finished', text: '', lastText: '', stopReason: 'end_turn', usage: zeroUsage(), errorStatus: null, retry: false }) }),
};

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mention-'));
  dirs.push(dataDir);
  vi.stubEnv('HOME', dataDir);
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone });
  const workers = testWorkers({ antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'agy' } });
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: { HOME: dataDir }, workers, brains: { antigravity: brain },
    modelKeys: { get: async () => undefined, set: async () => {}, delete: async () => {} }, emit: () => {}, voiceModel: null, ackJudge: null });
  connectProviders(ledger.db, ['antigravity']);
  yuan.chain.setChain(['antigravity']);
  await yuan.catalogs.load('antigravity');
  insertBot(ledger.db, { name: '文案官', role: '负责润色产品文案。', skills: [], at: new Date().toISOString() });
  cleanups.push(async () => { await yuan.close(); ledger.close(); });
  const deps: CommandDispatchDeps = { dataDir, config, ledger, writer, yuan, emit: () => {}, workers: () => workers, catalogs: yuan.catalogs, live: testLive(config) };
  const say = (text: string) => dispatchMessage(deps, { via: 'telegram', text, platformMsgId: `m-${Math.random()}` });
  const count = (sql: string) => (ledger.db.prepare(sql).get() as { n: number }).n;
  const said = (text: string) => ledger.db.prepare("SELECT processed FROM inbound WHERE source='chat' AND body=?").all(text) as { processed: number }[];
  return { dataDir, config, ledger, say, count, said, reopen: () => reconcile(dataDir, config.agent.device_id, ledger) };
}

describe('渠道里 @ 派工：来话先落成未处理，由元补全背景再派', () => {
  for (const text of ['@antigravity 整理报告', '@文案官 润色一下首页标语']) it(`${text}：只落一条未处理的来话，不直接建票；重启对账不重复`, async () => {
    const r = await setup();
    expect(await r.say(text)).toMatchObject({ ok: true, kind: 'mention' });
    expect(r.said(text)).toEqual([{ processed: 0 }]);
    expect(r.count('SELECT COUNT(*) n FROM tickets')).toBe(0);
    r.reopen();
    expect(r.said(text)).toEqual([{ processed: 0 }]);
  });
});
