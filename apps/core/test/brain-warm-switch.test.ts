import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { BrainChain } from '../src/agent/brain/chain.ts';
import { CustomModels } from '../src/agent/brain/custom.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import type { AgentRegistry } from '../src/agent/brain/registry.ts';
import { zeroUsage, type BrainProvider, type BrainWarm } from '../src/agent/brain/types.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { mountBrain } from '../src/http/brain.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { testConfig, testLive } from './helpers.ts';

function fakeCli(id: 'claude' | 'codex', warmed: BrainWarm[]): BrainProvider {
  return {
    id,
    detect: async () => ({ ok: true }),
    health: async () => ({ ok: true }),
    listModels: async () => [{ id: `${id}-m1`, label: `${id}-m1`, efforts: ['high'], defaultEffort: 'high' }],
    warm: async (w) => { warmed.push(w); },
    startTurn: () => ({ done: Promise.resolve({ status: 'finished', text: '', lastText: '', stopReason: 'end_turn', errorStatus: null, retry: false, usage: zeroUsage(), requests: 1, peakInput: 0 }), abort: () => {}, steer: () => {} }),
    close: async () => {},
  };
}

it('PUT /api/brain/chain 更换首位大脑时触发非阻塞预热；首位不变不重复预热', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-warm-switch-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1');
  const ledger = new Ledger(dataDir);
  const claudeWarms: BrainWarm[] = [];
  const codexWarms: BrainWarm[] = [];
  const chain = new BrainChain(ledger.db, { claude: fakeCli('claude', claudeWarms), codex: fakeCli('codex', codexWarms) });
  ledger.db.prepare('INSERT OR REPLACE INTO brain_order(brain, position) VALUES (?, 0), (?, 1)').run('claude', 'codex');
  chain.setChain(['claude', 'codex']);
  const warm = vi.fn();
  const app = new Hono();
  mountBrain(app, {
    chain, models: new CustomModels(ledger.db, { get: async () => undefined, set: async () => {}, delete: async () => {} }),
    permits: new BrainPermits(ledger), ledger, live: testLive(config),
    security: { env: {} }, registry: { list: async () => [], cached: () => undefined } as unknown as AgentRegistry, warm, changed: () => {},
  });
  try {
    // 首位仍是 claude，只是调整备选：不触发预热。
    const same = await app.request('/api/brain/chain', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chain: ['claude'] }) });
    expect(same.status).toBe(200);
    expect(warm).not.toHaveBeenCalled();

    // 首位切到 codex：触发一次预热。
    const switched = await app.request('/api/brain/chain', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chain: ['codex', 'claude'] }) });
    expect(switched.status).toBe(200);
    expect(warm).toHaveBeenCalledTimes(1);
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('yuan.warm 带回退渠道时，首次切到从未用过的 CLI 也能完成预热', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-warm-fallback-'));
  vi.stubEnv('HOME', dataDir);
  const config = testConfig(dataDir, 'http://127.0.0.1:1');
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const codexWarms: BrainWarm[] = [];
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: { HOME: dataDir }, brains: { codex: fakeCli('codex', codexWarms) }, emit: () => {}, voiceModel: null });
  ledger.db.prepare('INSERT OR REPLACE INTO brain_order(brain, position) VALUES (?, 0)').run('codex');
  yuan.chain.setChain(['codex']);
  try {
    // 无 brain_sessions 且无回退渠道时不预热；传回退渠道 web 时立刻预热 codex。
    await yuan.warm();
    expect(codexWarms).toHaveLength(0);
    await yuan.warm('web');
    expect(codexWarms).toHaveLength(1);
    expect(codexWarms[0]?.channel).toBe('web');
  } finally {
    vi.unstubAllEnvs();
    await yuan.close();
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
