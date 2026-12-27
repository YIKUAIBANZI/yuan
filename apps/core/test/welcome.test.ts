// 第一次用：全新的数据目录能直接起来，看板知道要不要带路。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { WelcomeResponse } from '@yuan/shared';
import { ensureDataDir } from '../src/init.ts';
import { createCore } from '../src/start.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, saveConfig, testConfig } from './helpers.ts';

let core: Awaited<ReturnType<typeof createCore>> | undefined;
const cleanup: (() => unknown)[] = [];
afterEach(async () => { await core?.close(); core = undefined; for (const fn of cleanup.splice(0)) await fn(); });
const fresh = () => { const home = mkdtempSync(join(tmpdir(), 'yuan-welcome-')); cleanup.push(() => rmSync(home, { recursive: true, force: true })); return join(home, 'yuan-data'); };
async function boot(dataDir: string) {
  const keys = new Map<string, string>();
  core = await createCore({ dataDir, env: {}, port: 0, output: () => {},
    modelKeys: { get: async (id) => keys.get(id), set: async (id, key) => { keys.set(id, key); }, delete: async (id) => { keys.delete(id); } } });
  const client = await boardClient(dataDir, core.port);
  const post = (path: string, body: unknown = {}) => client(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = async <T>(path: string) => await (await client(path)).json() as T;
  return { post, get, welcome: () => get<WelcomeResponse>('/api/welcome') };
}

it('没有数据目录也能起来；加好一个 API 模型就算配好；说过一句话就不再带路', async () => {
  const dataDir = fresh();
  ensureDataDir(dataDir);
  const r = await boot(dataDir);
  expect(await r.welcome()).toEqual({ show: true, step: 'name', steps: ['name', 'brain', 'workers', 'limits', 'job'], month_caps: [null, 20, 50, 100], jobs: expect.any(Array) });
  expect(await r.get('/api/meta')).toMatchObject({ model_configured: false });
  const llm = await startFakeLLM(); cleanup.push(() => llm.close());
  llm.plan.push({ text: 'ok' }, { text: '在的' });
  expect((await r.post('/api/brain/models', { api: 'openai-completions', url: `${llm.baseUrl}/v1`, full_url: false, model: 'm', label: '', max_tokens: 4000, key: 'fake-only-key' })).status).toBe(200);
  // 配置文件里一个模型都没写：看板加的这一家够用，不再说「没配置」「缺 key」。
  expect(await r.get('/api/meta')).toMatchObject({ model_configured: true, key_present: true });
  await r.post('/api/welcome', { step: 'workers' });
  expect(await r.welcome()).toMatchObject({ show: true, step: 'workers' });
  await r.post('/api/messages', { text: '在吗' });
  expect(await r.welcome()).toEqual({ show: false });
});

it('配置文件里写了模型的不问大脑；以前停在挑工人、派活那两步的照样接着走', async () => {
  const dataDir = fresh(); ensureDataDir(dataDir);
  saveConfig(dataDir, testConfig(dataDir, 'http://127.0.0.1:9'));
  const r = await boot(dataDir);
  expect(await r.welcome()).toMatchObject({ step: 'name', steps: ['name', 'workers', 'limits', 'job'] });
  for (const step of ['workers', 'limits', 'job']) { await r.post('/api/welcome', { step }); expect(await r.welcome()).toMatchObject({ show: true, step }); }
  // 停在挑大脑时又往配置文件里写了模型：从挑工人接着来。
  await r.post('/api/welcome', { step: 'brain' });
  expect(await r.welcome()).toMatchObject({ step: 'workers' });
});

it('点了跳过，重启也不再出现', async () => {
  const dataDir = fresh(); ensureDataDir(dataDir);
  await (await boot(dataDir)).post('/api/welcome', { step: 'done' });
  await core?.close(); core = undefined;
  expect(await (await boot(dataDir)).welcome()).toEqual({ show: false });
});

it('账本在、配置不见了：不拿模板顶上', () => {
  const dataDir = fresh(); ensureDataDir(dataDir);
  const yaml = join(dataDir, 'config/yuan.yaml');
  writeFileSync(yaml, 'mine'); ensureDataDir(dataDir);
  expect(readFileSync(yaml, 'utf8')).toBe('mine');
  rmSync(yaml); writeFileSync(join(dataDir, 'ledger.db'), ''); ensureDataDir(dataDir);
  expect(existsSync(yaml)).toBe(false);
});
