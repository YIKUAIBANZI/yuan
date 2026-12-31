import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import type { BrainResponse } from '@yuan/shared';
import { bundledCodex, makeAgent } from '../src/agent/brain/catalog.ts';
import { arrange, BrainChain, defaultPick } from '../src/agent/brain/chain.ts';
import { CodexBrain } from '../src/agent/brain/codex.ts';
import { CustomModels } from '../src/agent/brain/custom.ts';
import { DualBrain } from '../src/agent/brain/dual.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import type { BrainModel, BrainProvider } from '../src/agent/brain/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { Ledger } from '../src/ledger/db.ts';
import { codexInstall } from '../src/workers/codex.ts';
import { fakeCommand, fakeKeychain, testConfig, testLive } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30_000 * SLOW });
const FAKE = fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function codexFor(scenario: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-codex-cat-'));
  const ledger = new Ledger(dataDir);
  const brain = new CodexBrain({ dataDir, db: ledger.db, env: process.env, bin: [process.execPath, FAKE, `--scenario=${scenario}`] });
  cleanups.push(async () => { await brain.close(); ledger.close(); });
  return { dataDir, ledger, brain };
}

function fakeProvider(id: string, over: Partial<BrainProvider> = {}): BrainProvider {
  return {
    id,
    detect: async () => ({ ok: true }),
    health: async () => ({ ok: true }),
    listModels: async () => [{ id: `${id}-m1`, label: `${id} 模型`, efforts: ['high'], defaultEffort: 'high' }],
    startTurn: () => { throw new Error('unused'); },
    close: async () => {},
    ...over,
  };
}

function mountTestBrain(brains: Record<string, BrainProvider>, opts: { detectTimeoutMs?: number; freshMs?: number; changed?: () => void } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-brain-http-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1');
  const ledger = new Ledger(dataDir);
  const chain = new BrainChain(ledger.db, brains);
  ledger.db.prepare('DELETE FROM brain_order').run();
  [...Object.keys(brains), 'deepseek'].forEach((id, pos) => ledger.db.prepare('INSERT INTO brain_order(brain, position) VALUES (?, ?)').run(id, pos));
  const keys = { get: async () => undefined, set: async () => {}, delete: async () => {} };
  const models = new CustomModels(ledger.db, keys);
  const permits = new BrainPermits(ledger, { onChange: () => {} });
  const app = new Hono();
  mountBrain(app, {
    chain,
    models,
    permits,
    ledger,
    live: testLive(config),
    security: { env: {}, runSecurity: fakeKeychain().runSecurity },
    registry: agentRegistry(async () => ({ agents: [] })),
    ...(opts.detectTimeoutMs !== undefined && { detectTimeoutMs: opts.detectTimeoutMs }),
    ...(opts.freshMs !== undefined && { freshMs: opts.freshMs }),
    changed: opts.changed ?? (() => {}),
  });
  cleanups.push(async () => { await chain.close(); ledger.close(); });
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as BrainResponse & { error?: string } };
  };
  return { app, chain, ledger, call };
}

it('CodexBrain.listModels：按 nextCursor 翻页拉全并带 includeHidden，保留 hidden 标记', async () => {
  const { brain } = codexFor('models-paged');
  const models = await brain.listModels();
  expect(models).toEqual([
    { id: 'visible-1', label: '可见一', efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'hidden-1', label: '隐藏一', efforts: ['medium'], defaultEffort: 'medium', hidden: true },
    { id: 'visible-2', label: '可见二', efforts: ['low'], defaultEffort: 'low' },
    { id: 'hidden-2', label: '隐藏二', efforts: ['high'], defaultEffort: 'high', hidden: true },
  ]);
});

it('CodexBrain.listModels：旧版拒收 includeHidden 时回退空参数重试', async () => {
  const { brain } = codexFor('models-reject-hidden');
  const models = await brain.listModels();
  expect(models).toEqual([
    { id: 'legacy-model', label: '旧版模型', efforts: ['low'], defaultEffort: 'low' },
  ]);
});

it('CodexBrain.clearCache：清空内存缓存后下一次 listModels 重新读取最新目录', async () => {
  const { dataDir, brain } = codexFor('models-dynamic');
  expect((await brain.listModels()).map((m) => m.id)).toEqual(['gen-1']);
  writeFileSync(join(dataDir, 'brain', 'codex-home', 'model-generation'), '2');
  // 未清缓存前命中内存。
  expect((await brain.listModels()).map((m) => m.id)).toEqual(['gen-1']);
  brain.clearCache();
  expect((await brain.listModels()).map((m) => m.id)).toEqual(['gen-2']);
});

it('arrange 与 defaultPick：hidden 型号默认关闭，手动启用后可见', () => {
  const raw: BrainModel[] = [
    { id: 'h0', label: '隐藏零', efforts: ['high'], defaultEffort: 'high', hidden: true },
    { id: 'v1', label: '可见一', efforts: ['high'], defaultEffort: 'high' },
    { id: 'h1', label: '隐藏一', efforts: ['low'], defaultEffort: 'low', hidden: true },
  ];
  const initial = arrange(raw, undefined);
  expect(initial.map((m) => [m.id, Boolean(m.off), Boolean(m.hidden)])).toEqual([
    ['h0', true, true],
    ['v1', false, false],
    ['h1', true, true],
  ]);
  expect(defaultPick(undefined, initial)).toEqual({ model: 'v1', effort: 'high' });

  // 主人手动启用 h1（包含在 order 且不在 off），新发现的 h0 不在 order 仍保持关闭。
  const enabled = arrange(raw, { order: ['v1', 'h1'], off: [], starred: [] });
  expect(enabled.find((m) => m.id === 'h1')?.off).toBeUndefined();
  expect(enabled.find((m) => m.id === 'h0')?.off).toBe(true);
});

it('原生 CodexBrain 与 codex-acp 对齐同一份随包锁定二进制', () => {
  const bundled = bundledCodex();
  expect(bundled).toBe(codexInstall().binary);
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-codex-align-'));
  const ledger = new Ledger(dataDir);
  cleanups.push(() => ledger.close());
  const dual = makeAgent('codex', { dataDir, db: ledger.db, env: process.env }, '/opt/homebrew/bin/codex');
  expect(dual).toBeInstanceOf(DualBrain);
  const nativeBin = (dual as unknown as { native: { bin: string[] } }).native.bin;
  expect(nativeBin).toEqual([bundled]);
});

it('/api/brain：单路失败或超时由 Promise.allSettled 隔离，不拖垮其他健康提供方', async () => {
  const healthy = fakeProvider('claude', {
    listModels: async () => [
      { id: 'c1', label: 'Claude 1', efforts: ['high'], defaultEffort: 'high' },
      { id: 'c-hidden', label: 'Claude Hidden', efforts: ['low'], defaultEffort: 'low', hidden: true },
    ],
  });
  const crashing = fakeProvider('codex', { detect: async () => { throw new Error('boom'); } });
  const slow = fakeProvider('antigravity', { detect: () => new Promise(() => {}) });

  const { call } = mountTestBrain({ claude: healthy, codex: crashing, antigravity: slow }, { detectTimeoutMs: 40 });
  const res = await call('/api/brain');
  expect(res.status).toBe(200);
  expect(res.json.brains.find((b) => b.id === 'claude')?.models.map((m) => [m.id, Boolean(m.off)])).toEqual([
    ['c1', false],
    ['c-hidden', true],
  ]);
  expect(res.json.brains.find((b) => b.id === 'codex')?.unavailable?.reason).toBe('检测失败');
  expect(res.json.brains.find((b) => b.id === 'antigravity')?.unavailable?.reason).toBe('检测超时');

  // 默认关闭的 hidden 型号直接设 pick 会被 409 拒绝。
  const pickHidden = await call('/api/brain/claude/pick', 'PUT', { model: 'c-hidden', effort: 'low' });
  expect(pickHidden).toMatchObject({ status: 409, json: { error: '这个型号关掉了' } });
});

it('/api/brain：过期后先立即返回旧快照并在后台重验推 brain.changed；POST /detect 清空提供方缓存', async () => {
  let gen = 1;
  let clearCount = 0;
  let releaseRevalidate!: () => void;
  let holdNext = false;
  const native = fakeProvider('codex', {
    listModels: async () => {
      if (holdNext) {
        holdNext = false;
        await new Promise<void>((r) => { releaseRevalidate = r; });
      }
      return [{ id: `m-${gen}`, label: `模型 ${gen}`, efforts: ['high'], defaultEffort: 'high' }];
    },
    clearCache: () => { clearCount++; },
  });
  const acp = fakeProvider('codex', { clearCache: () => { clearCount++; } });
  const dual = new DualBrain({ native, acp });
  const changed = vi.fn();

  const { call } = mountTestBrain({ codex: dual }, { freshMs: 25, changed });

  // 首次冷启动拿到 gen=1。
  const first = await call('/api/brain');
  expect(first.json.brains.find((b) => b.id === 'codex')?.models.map((m) => m.id)).toEqual(['m-1']);

  // 等过期后，设置后台重验卡住，验证 /api/brain 先立即返回旧快照 m-1。
  await delay(35);
  gen = 2;
  holdNext = true;
  const stale = await call('/api/brain');
  expect(stale.json.brains.find((b) => b.id === 'codex')?.models.map((m) => m.id)).toEqual(['m-1']);
  expect(changed).not.toHaveBeenCalled();

  // 放行后台重验后推 brain.changed，再读即为新快照 m-2。
  releaseRevalidate();
  await delay(20);
  expect(changed).toHaveBeenCalledTimes(1);
  const refreshed = await call('/api/brain');
  expect(refreshed.json.brains.find((b) => b.id === 'codex')?.models.map((m) => m.id)).toEqual(['m-2']);

  // POST /api/brain/detect 清空双路内存缓存并强制重拉 gen=3。
  gen = 3;
  const detected = await call('/api/brain/detect', 'POST');
  expect(clearCount).toBe(2);
  expect(detected.json.brains.find((b) => b.id === 'codex')?.models.map((m) => m.id)).toEqual(['m-3']);
});

it('单独刷新 Claude 更新快照，不检测别家，空目录明确报错并保留原列表', async () => {
  const other = vi.fn(async () => ({ ok: true as const }));
  const refreshModels = vi.fn().mockResolvedValueOnce([{ id: 'new', label: '新型号', efforts: [] }]).mockResolvedValue([]);
  const { call } = mountTestBrain({ claude: fakeProvider('claude', { refreshModels }), codex: fakeProvider('codex', { detect: other }) });
  await call('/api/brain');
  const refresh = () => call('/api/brain/claude/models/refresh', 'POST');
  expect((await refresh()).json.brains[0]?.models[0]?.id).toBe('new');
  expect((await call('/api/brain/claude/pick', 'PUT', { model: 'new', effort: null })).status).toBe(200);
  expect((await refresh()).status).toBe(502);
  expect((await call('/api/brain')).json.brains[0]?.models[0]?.id).toBe('new');
  expect(other).toHaveBeenCalledTimes(1);
});

it('设置按启动时选定的 Codex 来源显示，单独核实本机版本，失败不借用内置号', async () => {
  const { ledger, dataDir } = codexFor('normal');
  const write = (code: number) => fakeCommand(dataDir, 'codex', `echo codex-cli 1.2.3\nexit ${code}`);
  const local = write(0);
  const info = async (bundled: boolean, path?: string) => {
    const brain = new CodexBrain({ dataDir, db: ledger.db, env: { HOME: dataDir, PATH: process.env.PATH },
      bin: [process.execPath, FAKE], installation: { bundled, local: () => path } });
    const { call } = mountTestBrain({ codex: brain });
    return (await call('/api/brain')).json.brains[0]?.codex;
  };
  expect(await info(true, local)).toMatchObject({ source: 'bundled', bundled: '0.134.0', local: '1.2.3' });
  expect(await info(false, process.execPath)).toMatchObject({ source: 'local', bundled: null, local: '0.134.0' });
  write(1);
  expect(await info(true, local)).toMatchObject({ local: '无法核实' });
  expect(await info(true)).toMatchObject({ local: null });
});
