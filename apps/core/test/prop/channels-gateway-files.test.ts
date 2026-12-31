import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BrainProvider } from '../../src/agent/brain/types.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { Yuan } from '../../src/agent/yuan.ts';
import { createGateway } from '../../src/channels/gateway.ts';
import type { ChannelManager } from '../../src/channels/manager.ts';
import { dispatchMessage } from '../../src/commands/dispatch.ts';
import { connectProviders, testConfig, testLive, testWorkers } from '../helpers.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { everyOne, product } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30_000 * SLOW });

it('任何渠道、任何来话形状带的附件都登记在那句话名下，忘掉后原文件不在', async () => {
  const f = forgetFixture();
  vi.stubEnv('HOME', f.dataDir);
  const config = testConfig(f.dataDir, 'http://127.0.0.1:9');
  const workers = testWorkers({ antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'agy' } });
  const brain: BrainProvider = {
    id: 'antigravity', detect: async () => ({ ok: true }), health: async () => ({ ok: true }), availableCommands: () => [], close: async () => {},
    listModels: async () => [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    startTurn: () => ({ steer: () => {}, abort: () => {}, done: Promise.resolve({ status: 'finished', text: '', lastText: '', stopReason: 'end_turn', usage: zeroUsage(), errorStatus: null, retry: false }) }),
  };
  const yuan = new Yuan({ dataDir: f.dataDir, config, ledger: f.ledger, writer: f.writer, env: { HOME: f.dataDir }, workers, brains: { antigravity: brain },
    modelKeys: { get: async () => undefined, set: async () => {}, delete: async () => {} }, emit: () => {}, voiceModel: null, ackJudge: null });
  connectProviders(f.ledger.db, ['antigravity']);
  yuan.chain.setChain(['antigravity']);
  await yuan.catalogs.load('antigravity');
  const manager = { binding: () => ({ owner_id: 'o', chat_id: 'c', context_token: null }), refresh: () => {} } as unknown as ChannelManager;
  const dispatch = { dataDir: f.dataDir, config, ledger: f.ledger, writer: f.writer, yuan, emit: () => {}, workers: () => workers, catalogs: yuan.catalogs, live: testLive(config) };
  const gateway = (o: object) => createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.router, emit: () => {}, manager, onDecided: () => {}, ...o });
  const routes = {
    direct: gateway({}),
    dispatch: gateway({ yuan, dispatch: (input: Parameters<typeof dispatchMessage>[1]) => dispatchMessage(dispatch, input) }),
    refused: gateway({ dispatch: async () => ({ ok: false, error: '没有这个命令' }) }),
  };
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-files-'));
  const sent: { id: string; paths: string[] }[] = [];
  // 「批」「停」带着附件时是一句普通的话，也得照样登记。
  const cases = [...product(['telegram', 'feishu', 'weixin', 'whatsapp'] as const, [0, 2], [
    ['direct', '外贸合同'], ['direct', '停'], ['direct', '批 K7'], ['direct', ''], ['dispatch', '@antigravity 看看外贸'], ['dispatch', '外贸材料'], ['dispatch', '@没有这个 外贸'], ['refused', '外贸'],
  ] as const)];
  for (const [i, [channel, count, [route, text]]] of cases.entries()) {
    const files = Array.from({ length: count }, (_, n) => { const p = join(dir, `外贸-${i}-${n}.png`); writeFileSync(p, 'x'); return p; });
    const id = `m${i}`;
    await routes[route]({ channel, platformMsgId: id, sender: 'o', senderLabel: 'o', chatId: 'c', text, files });
    sent.push({ id, paths: files });
  }
  let withFiles = 0;
  expect(everyOne(sent, ({ id, paths }) => {
    const rows = f.ledger.db.prepare('SELECT f.path FROM inbound i JOIN inbound_files f ON f.inbound_id=i.id WHERE i.platform_msg_id=? ORDER BY f.rowid').all(id) as { path: string }[];
    expect(rows.map((r) => r.path)).toEqual(paths);
    if (paths.length) withFiles++;
  })).toBe(64);
  expect(withFiles).toBe(32);
  await yuan.close();
  await f.router.settled();
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(sent.flatMap((s) => s.paths).filter((p) => existsSync(p))).toEqual([]);
});
