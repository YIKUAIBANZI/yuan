import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { BrainProvider } from '../../src/agent/brain/types.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { reconcile } from '../../src/agent/reconcile.ts';
import { Yuan } from '../../src/agent/yuan.ts';
import { insertBot } from '../../src/bots/store.ts';
import { dispatchMessage, type CommandDispatchDeps } from '../../src/commands/dispatch.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { connectProviders, testConfig, testLive, testWorkers } from '../helpers.ts';

const dirs: string[] = []; const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => { vi.unstubAllEnvs(); for (const fn of cleanups.reverse()) await fn(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const brain: BrainProvider = {
  id: 'antigravity', detect: async () => ({ ok: true }), health: async () => ({ ok: true }),
  listModels: async () => [{ id: 'm', label: 'm', efforts: ['low'] }], availableCommands: () => [], close: async () => {},
  startTurn: () => ({ steer: () => {}, abort: () => {}, done: Promise.resolve({ status: 'finished', text: '', lastText: '', stopReason: 'end_turn', usage: zeroUsage(), errorStatus: null, retry: false }) }),
};

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-mention-')); dirs.push(dataDir);
  vi.stubEnv('HOME', dataDir);
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone });
  const workers = testWorkers({ antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'agy' } });
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: { HOME: dataDir }, workers, brains: { antigravity: brain },
    modelKeys: { get: async () => undefined, set: async () => {}, delete: async () => {} }, emit: () => {}, voiceModel: null, ackJudge: null });
  // 只看落盘：不让元真的起一轮。
  yuan.kick = () => {};
  connectProviders(ledger.db, ['antigravity']);
  yuan.chain.setChain(['antigravity']);
  await yuan.catalogs.load('antigravity');
  insertBot(ledger.db, { name: '文案官', role: '负责润色产品文案。', skills: [], at: new Date().toISOString() });
  cleanups.push(async () => { await yuan.close(); ledger.close(); });
  const deps: CommandDispatchDeps = { dataDir, config, ledger, writer, yuan, emit: () => {}, workers: () => workers, catalogs: yuan.catalogs, live: testLive(config) };
  return { dataDir, config, ledger, deps };
}

/** 第 at 次写库（第 0 次起）抛错，当进程在那儿死掉：之后的写一律不再落。 */
function crashAt(ledger: Ledger, at: number) {
  const db = ledger.db; const prepare = db.prepare.bind(db);
  let writes = 0;
  const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    const run = statement.run.bind(statement);
    statement.run = ((...args: unknown[]) => { if (writes++ >= at) throw new Error('崩了'); return run(...args); }) as typeof statement.run;
    return statement;
  }) as typeof db.prepare);
  return { restore: () => spy.mockRestore(), writes: () => writes };
}

it('@ 工人或专岗的来话，在任意一次写库时崩掉，重启后要么原样等着处理要么连工单和回执一起在', async () => {
  const r = await setup();
  const count = (sql: string, ...p: unknown[]) => (r.ledger.db.prepare(sql).get(...p) as { n: number }).n;
  let crashes = 0; let n = 0;
  for (const target of ['@antigravity', '@文案官']) {
    for (let at = 0; ; at++) {
      const text = `${target} 整理第 ${n++} 份报告`;
      const tickets = count('SELECT COUNT(*) n FROM tickets');
      const crash = crashAt(r.ledger, at);
      let failed = false;
      try { await dispatchMessage(r.deps, { via: 'telegram', text, platformMsgId: `m-${n}` }); } catch (error) { expect((error as Error).message).toBe('崩了'); failed = true; }
      crash.restore();
      reconcile(r.dataDir, r.config.agent.device_id, r.ledger);
      const rows = r.ledger.db.prepare("SELECT id,processed FROM inbound WHERE source='chat' AND body=?").all(text) as { id: string; processed: number }[];
      expect(rows.length, `${text} 第 ${at} 次写`).toBe(1);
      const made = count('SELECT COUNT(*) n FROM tickets') - tickets;
      const replied = count('SELECT COUNT(*) n FROM replies WHERE turn_id=?', `turn-${rows[0]?.id}`);
      expect(rows[0]?.processed === 0 ? { made: 0, replied: 0 } : { made: 1, replied: 1 }, `${text} 第 ${at} 次写`).toEqual({ made, replied });
      if (!failed) break;
      crashes++;
    }
  }
  expect(crashes).toBeGreaterThanOrEqual(4);
});
