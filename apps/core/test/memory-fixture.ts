import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { syncPromptReleases } from '../src/memory/consolidate.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { workersSchema } from '../src/workers/registry.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { createMemoryApp, isMemoryPath } from '../src/http/memory.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { testConfig } from './helpers.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
// 保留临时目录作验收证据，不接触真实数据。
export function memoryFixture(withWorkers = false, heldoutDir?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-memory-b-'));
  const fake = startInProcessFakeLLM();
  const config = testConfig(dataDir, fake.baseUrl);
  const ledger = new Ledger(dataDir);
  syncPromptReleases(ledger);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone, ...(heldoutDir && { heldoutDir }) });
  const hub = new StreamHub();
  const router = new Yuan({ dataDir, config, ledger, writer, ...(withWorkers ? { workers: workersSchema.parse({ workers: {}, bash_allow: [] }) } : {}), env: { YUAN_TEST_KEY: 'fake' }, retryDelaysMs: [0, 0, 0], emit: e => hub.publish(e) });
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub, port: () => 8765 });
  const memory = createMemoryApp({ dataDir, config, ledger, writer, yuan: router, port: () => 8765 });
  const send = (url: string, init?: RequestInit) => isMemoryPath(new URL(url).pathname) ? memory.request(url, init) : app.request(url, init);
  cleanups.push(async () => { await router.close(); hub.close(); ledger.close(); await fake.close(); });
  return { dataDir, fake, config, ledger, writer, router, send,
    git: (...args: string[]) => execFileSync('git', ['-C', join(dataDir, 'memory'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dataDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }),
    say: async (text: string, thread = 'thr-main') => { const u = writer.user(text, thread); ledger.recordUser(u); router.kick(); await router.settled(); return u; },
  };
}
