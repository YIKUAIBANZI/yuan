// 左栏「额度」小窗的接口和 DeepSeek 余额：主人在小窗里看到哪几行、各剩多少。
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QuotaResponse } from '@yuan/shared';
import { deepseekBalance } from '../src/agent/brain/balance.ts';
import type { ApiModel } from '../src/agent/brain/api-models.ts';
import { watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { mountSettings, type SettingsDeps } from '../src/settings/http.ts';
import { setSetting, type Live } from '../src/settings/store.ts';
import { testConfig, testWorkers } from './helpers.ts';

let dir: string; let ledger: Ledger; let app: Hono; let deps: SettingsDeps; let models: ApiModel[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-quota-pop-'));
  const config = testConfig(dir, 'http://127.0.0.1:1');
  ledger = new Ledger(dir);
  const live: Live = { config, workers: testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }), watchdog: watchdogSchema.parse({}) };
  models = [];
  deps = { dataDir: dir, ledger, live, env: {}, emit: () => {}, apiModels: () => models } as unknown as SettingsDeps;
  app = new Hono(); mountSettings(app, deps);
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const later = (mins: number) => new Date(Date.now() + mins * 60000).toISOString();
const sample = (who: string, window: string, windowMins: number, usedPct: number, resetsAt = later(600)) =>
  quotaSample(ledger, { who, window, windowMins, usedPct, resetsAt });
const get = async () => await (await app.request('/api/settings/quota')).json() as QuotaResponse;
const refresh = async () => {
  const r = await app.request('/api/settings/quota/refresh', { method: 'POST' });
  expect(r.status).toBe(200);
  return await r.json() as QuotaResponse;
};
const logs = () => readdirSync(join(dir, 'logs')).filter((f) => f.startsWith('core-')).map((f) => readFileSync(join(dir, 'logs', f), 'utf8')).join('');
const model = (id: string, baseUrl: string) => ({ id, label: id, spec: { provider: id, api: 'openai-completions', baseUrl, model: id } }) as ApiModel;
const deepseek = () => model('deepseek', 'https://api.deepseek.com/v1');

it('5 小时和每周两条读数并成一行，剩多少是 100 减用掉的', async () => {
  const short = later(60); const week = later(3000);
  sample('brain:claude', 'five_hour', 300, 40, short);
  sample('brain:claude', 'seven_day', 10080, 25, week);
  const { rows } = await get();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ label: 'Claude', short: { left_pct: 60, resets_at: short }, week: { left_pct: 75, resets_at: week } });
  expect(rows[0]).not.toHaveProperty('group');
});

it('几家的先后照大脑次序排，次序里没有的排后面', async () => {
  sample('brain:antigravity', 'Gemini Models/300', 300, 1);
  sample('brain:claude', 'five_hour', 300, 1);
  sample('brain:codex', 'primary', 300, 1);
  setSetting(ledger, 'brain.chain', ['codex', 'claude']);
  expect((await get()).rows.map((r) => r.label)).toEqual(['Codex', 'Claude', 'Antigravity']);
  setSetting(ledger, 'brain.chain', ['claude', 'codex']);
  expect((await get()).rows.map((r) => r.label)).toEqual(['Claude', 'Codex', 'Antigravity']);
});

it('过了重置时间的读数不出', async () => {
  sample('brain:claude', 'five_hour', 300, 50, later(-1));
  sample('brain:claude', 'seven_day', 10080, 20);
  sample('brain:codex', 'primary', 300, 50, later(-1));
  const { rows, topups } = await get();
  expect(rows.map((r) => r.label)).toEqual(['Claude']);
  expect(rows[0]).not.toHaveProperty('short');
  expect(rows[0]?.week?.left_pct).toBe(80);
  expect(topups.map((t) => t.label)).toEqual(['Claude']);
});

it('只管一个型号的 seven_day_opus 不顶掉每周那条', async () => {
  sample('brain:claude', 'seven_day', 10080, 25);
  sample('brain:claude', 'seven_day_opus', 10080, 90);
  expect((await get()).rows.map((r) => r.week?.left_pct)).toEqual([75]);
});

it('Antigravity 两组额度分两行，各带组名和自己的数', async () => {
  sample('brain:antigravity', 'Gemini Models/300', 300, 9);
  sample('brain:antigravity', 'Gemini Models/10080', 10080, 44);
  sample('brain:antigravity', 'Claude and GPT models/300', 300, 0);
  sample('brain:antigravity', 'Claude and GPT models/10080', 10080, 50);
  const { rows, topups } = await get();
  expect(rows.map((r) => [r.label, r.group, r.short?.left_pct, r.week?.left_pct])).toEqual([
    ['Antigravity', 'Claude and GPT', 100, 50], ['Antigravity', 'Gemini', 91, 56],
  ]);
  expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  expect(topups).toEqual([{ label: 'Antigravity', url: 'https://one.google.com/ai/credits' }]);
});

it('「添加额度」只列画出来的几家', async () => {
  sample('brain:claude', 'five_hour', 300, 1);
  sample('brain:gemini', 'daily/300', 300, 1); // 画得出来，但没有加额度的地方
  sample('brain:codex', 'monthly', 43200, 1); // 不是 5 小时或每周，不画
  const { rows, topups } = await get();
  expect(rows).toHaveLength(2);
  expect(topups).toEqual([{ label: 'Claude', url: 'https://claude.ai/settings/usage' }]);
});

it('刷新时额度和余额都现读，回的是读完以后的', async () => {
  models = [deepseek()];
  const quota = vi.fn(async () => { sample('brain:codex', 'primary', 300, 30); }); deps.quota = quota;
  const balance = vi.fn(async () => ({ text: '¥12.30', empty: false })); deps.balance = balance;
  const { rows, topups } = await refresh();
  expect(quota).toHaveBeenCalledOnce();
  expect(balance).toHaveBeenCalledOnce();
  expect(rows).toMatchObject([{ label: 'Codex', short: { left_pct: 70 } }, { id: 'deepseek', label: 'DeepSeek', balance: { text: '¥12.30', empty: false } }]);
  expect(topups.map((t) => t.label)).toEqual(['Codex', 'DeepSeek']);
  // 记着的余额，再开小窗不用现查也在。
  expect((await get()).rows.at(-1)?.balance?.text).toBe('¥12.30');
});

it('读额度失败：照样回 200，旧读数还在，日志里有原始报错', async () => {
  sample('brain:claude', 'five_hour', 300, 40);
  deps.quota = async () => { throw new Error('claude 额度接口炸了'); };
  const { rows } = await refresh();
  expect(rows).toMatchObject([{ label: 'Claude', short: { left_pct: 60 } }]);
  expect(logs()).toContain('quota_refresh_failed');
  expect(logs()).toContain('claude 额度接口炸了');
});

it('没存 DeepSeek 的 key：刷新后没有 DeepSeek 那行', async () => {
  models = [deepseek()];
  deps.balance = async () => null;
  const { rows, topups } = await refresh();
  expect(rows).toEqual([]);
  expect(topups).toEqual([]);
});

it('余额读失败：DeepSeek 那行还在，balance 为 null，原因进日志', async () => {
  models = [deepseek()];
  deps.balance = async () => { throw new Error('DeepSeek 余额接口回 HTTP 500'); };
  const { rows } = await refresh();
  expect(rows).toEqual([{ id: 'deepseek', label: 'DeepSeek', icon: expect.stringMatching(/^data:image\/svg\+xml,.*%3Ctitle%3EDeepSeek%3C%2Ftitle%3E/), balance: null }]);
  expect(logs()).toContain('quota_refresh_failed');
  expect(logs()).toContain('DeepSeek 余额接口回 HTTP 500');
});

// —— DeepSeek 余额接口 ——
const yuan = (list: ApiModel[], keys: Record<string, string>) => ({
  apiModels: () => list,
  apiModel: async (id: string | null) => { const m = list.find((x) => x.id === id); const apiKey = keys[id ?? '']; return m && apiKey ? { ...m, apiKey } : null; },
});
const reply = (infos: [string, string][], available = true, status = 200) => vi.fn<typeof fetch>(async () =>
  new Response(JSON.stringify({ is_available: available, balance_infos: infos.map(([currency, total_balance]) => ({ currency, total_balance })) }), { status }));

it('余额：带着 key 问官方余额接口，人民币写成 ¥', async () => {
  const get = reply([['CNY', '110.00']]);
  expect(await deepseekBalance(yuan([deepseek()], { deepseek: 'sk-fake' }), get)).toEqual({ text: '¥110.00', empty: false });
  expect(get).toHaveBeenCalledOnce();
  expect(String(get.mock.calls[0]?.[0])).toBe('https://api.deepseek.com/user/balance');
  expect(new Headers(get.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer sk-fake');
});

it('余额不够调用了标成 empty', async () => {
  expect(await deepseekBalance(yuan([deepseek()], { deepseek: 'k' }), reply([['CNY', '0.00']], false))).toEqual({ text: '¥0.00', empty: true });
});

it('余额接口回非 2xx 就抛错，带着状态码', async () => {
  await expect(deepseekBalance(yuan([deepseek()], { deepseek: 'k' }), reply([], true, 401))).rejects.toThrow('HTTP 401');
});

it('第一个 DeepSeek 模型没存 key 就用下一个', async () => {
  const get = reply([['CNY', '5.00']]);
  const list = [deepseek(), model('mine', 'https://api.deepseek.com')];
  expect((await deepseekBalance(yuan(list, { mine: 'sk-mine' }), get))?.text).toBe('¥5.00');
  expect(new Headers(get.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer sk-mine');
});

it('没有 DeepSeek 模型：不发请求，也不把别家的 key 带出去', async () => {
  const get = reply([['CNY', '1']]);
  expect(await deepseekBalance(yuan([model('other', 'https://api.openai.com/v1')], { other: 'k' }), get)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});
