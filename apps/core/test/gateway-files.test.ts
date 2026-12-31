import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BrainProvider } from '../src/agent/brain/types.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { createGateway } from '../src/channels/gateway.ts';
import type { ChannelManager } from '../src/channels/manager.ts';
import type { Incoming } from '../src/channels/types.ts';
import { dispatchMessage } from '../src/commands/dispatch.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { connectProviders, testConfig, testLive, testWorkers } from './helpers.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const manager = { binding: () => ({ owner_id: 'owner', chat_id: 'chat-1', context_token: null }), refresh: () => {} } as unknown as ChannelManager;
const photo = (name = '图.png') => { const dir = mkdtempSync(join(tmpdir(), 'yuan-gw-files-')); dirs.push(dir); const path = join(dir, name); writeFileSync(path, 'png-bytes'); return path; };
const incoming = (text: string, files: string[]): Incoming => ({ channel: 'telegram', platformMsgId: `m-${Math.random()}`, sender: 'owner', senderLabel: 'ow…er', chatId: 'chat-1', text, files });

it('渠道图片加文字：登记进 inbound_files，话里的「[收到文件] 路径」只有一行；忘掉这句话时原文件跟着删', async () => {
  const f = forgetFixture();
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.router, emit: () => {}, manager, onDecided: () => {} });
  const path = photo();
  await receive(incoming('这是我外贸的合同', [path]));
  await f.router.settled();

  const row = f.ledger.db.prepare("SELECT id,body FROM inbound WHERE via='telegram'").get() as { id: string; body: string };
  expect(f.ledger.db.prepare('SELECT path,name FROM inbound_files WHERE inbound_id=?').all(row.id)).toEqual([{ path, name: '图.png' }]);
  expect(row.body.split(`[收到文件] ${path}`)).toHaveLength(2);

  const { proposal } = await f.propose();
  expect(proposal.scope.files.map(x => x.file)).toContain(path);
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(existsSync(path)).toBe(false);
});

it('渠道里「@工人 看看这个」带附件：来话登记 inbound_files，正文带一行文件', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-gw-mention-')); dirs.push(dataDir);
  vi.stubEnv('HOME', dataDir);
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone });
  const workers = testWorkers({ antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'agy' } });
  const brain: BrainProvider = {
    id: 'antigravity', detect: async () => ({ ok: true }), health: async () => ({ ok: true }), availableCommands: () => [], close: async () => {},
    listModels: async () => [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    startTurn: () => ({ steer: () => {}, abort: () => {}, done: Promise.resolve({ status: 'finished', text: '', lastText: '', stopReason: 'end_turn', usage: zeroUsage(), errorStatus: null, retry: false }) }),
  };
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: { HOME: dataDir }, workers, brains: { antigravity: brain },
    modelKeys: { get: async () => undefined, set: async () => {}, delete: async () => {} }, emit: () => {}, voiceModel: null, ackJudge: null });
  cleanups.push(async () => { await yuan.close(); ledger.close(); });
  connectProviders(ledger.db, ['antigravity']);
  yuan.chain.setChain(['antigravity']);
  await yuan.catalogs.load('antigravity');
  const deps = { dataDir, config, ledger, writer, yuan, emit: () => {}, workers: () => workers, catalogs: yuan.catalogs, live: testLive(config) };
  const receive = createGateway({ ledger, writer, yuan, emit: () => {}, manager, onDecided: () => {}, dispatch: (input) => dispatchMessage(deps, input) });

  const path = photo();
  await receive(incoming('@antigravity 看看这个', [path]));
  const row = ledger.db.prepare("SELECT id FROM inbound WHERE via='telegram'").get() as { id: string };
  expect(ledger.db.prepare('SELECT path FROM inbound_files WHERE inbound_id=?').all(row.id)).toEqual([{ path }]);
  const { body } = ledger.db.prepare('SELECT body FROM inbound WHERE id=?').get(row.id) as { body: string };
  expect(body.split(`[收到文件] ${path}`)).toHaveLength(2);
});
