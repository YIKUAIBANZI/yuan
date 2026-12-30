import { expect, it } from 'vitest';
import { claudeQuota, codexQuota } from '../src/workers/quota.ts';
import { costUsd, priceParts } from '../src/metrics/prices.ts';

// 每种词元各一百万，算出来的钱正好是表里每百万词元的单价。
const M = { input: 1e6, cacheRead: 1e6, cacheWrite: 1e6, output: 1e6 };
// 周三：UTC 08:00 是高峰，12:00 是低谷；周六全天低谷。
const PEAK = new Date('2026-12-02T08:00:00Z');
const parts = (r: ReturnType<typeof priceParts>) => Object.values(r?.parts ?? {});
const OFF = new Date('2026-12-02T12:00:00Z');
const WEEKEND = new Date('2026-12-05T08:00:00Z');

it('按量计费的 deepseek-flash：高峰按表，低谷半价；没有缓存写入价按输入价；不是估算', () => {
  const peak = priceParts('local', 'deepseek-flash', M, PEAK);
  expect(peak?.parts.input).toBeCloseTo(0.30, 9); expect(peak?.parts.cache_read).toBeCloseTo(0.006, 9);
  expect(peak?.parts.cache_write).toBeCloseTo(0.30, 9); expect(peak?.parts.output).toBeCloseTo(1.20, 9);
  expect(peak?.saved).toBeCloseTo(0.294, 9); expect(peak?.estimated).toBe(false);
  expect(costUsd('local', 'deepseek-flash', M, PEAK)).toBeCloseTo(1.806, 9);
  expect(costUsd('local', 'deepseek-flash', M, OFF)).toBeCloseTo(0.903, 9);
  expect(costUsd('local', 'deepseek-flash', M, WEEKEND)).toBeCloseTo(0.903, 9);
  expect(priceParts('local', 'deepseek-flash', M, OFF)?.saved).toBeCloseTo(0.147, 9);
});

it('Claude 按名字里的系列匹配，别名和全名同价；四种词元各自的钱；是估算，costUsd 回 null', () => {
  const opus = priceParts('claude', 'claude-opus-5-5', M, PEAK);
    [4, 0.2, 5, 20].forEach((v, i) => expect(parts(opus)[i]).toBeCloseTo(v, 9));
  expect(opus?.saved).toBeCloseTo(3.8, 9); expect(opus?.estimated).toBe(true);
  expect(priceParts('claude', 'opus', M, PEAK)).toEqual(opus);
  [8, 0.2, 10, 40].forEach((v, i) => expect(parts(priceParts('claude', 'fable', M, PEAK))[i]).toBeCloseTo(v, 9));
  [2, 0.1, 2.5, 10].forEach((v, i) => expect(parts(priceParts('claude', 'claude-sonnet-5-5', M, PEAK))[i]).toBeCloseTo(v, 9));
  [0.1, 0.01, 0.125, 0.5].forEach((v, i) => expect(parts(priceParts('claude', 'claude-haiku-5', M, PEAK))[i]).toBeCloseTo(v, 9));
  expect(priceParts('claude', 'claude-mystery-1', M, PEAK)).toBeNull();
  expect(costUsd('claude', 'claude-opus-5-5', M, PEAK)).toBeNull();
  // 订阅的不分时段：低谷也是同一个价。
  expect(priceParts('claude', 'opus', M, OFF)).toEqual(opus);
});

it('Codex 缓存写入按自己的价，没有写入价的按输入价；不认识的型号和不认识的家回 null；costUsd 回 null', () => {
  const sol = priceParts('codex', 'gpt-6.1-sol', M, PEAK);
  [2, 0.1, 2.5, 10].forEach((v, i) => expect(parts(sol)[i]).toBeCloseTo(v, 9));
  expect(sol?.saved).toBeCloseTo(1.9, 9); expect(sol?.estimated).toBe(true);
  expect(costUsd('codex', 'gpt-6.1-sol', M, PEAK)).toBeNull();
  [1.75, 0.175, 1.75, 14].forEach((v, i) => expect(parts(priceParts('codex', 'gpt-5.3-codex', M, PEAK))[i]).toBeCloseTo(v, 9));
  expect(priceParts('codex', 'gpt-9', M, PEAK)).toBeNull();
  expect(priceParts('local', 'mystery-model', M, PEAK)).toBeNull();
  expect(costUsd('local', 'mystery-model', M, PEAK)).toBeNull();
});

it('Gemini、新 Codex 型号、Antigravity 里的 Claude 都有估价，不进每月上限', () => {
  for (const [provider, model, want] of [
    ['antigravity', 'gemini-helium', [1.5, 0.075, 1.5, 7.5]],
    ['antigravity', 'gemini-4-neon', [3, 0.15, 3, 15]],
    ['codex', 'gpt-6.3-astra', [8, 0.4, 10, 40]],
  ] as const) {
    const r = priceParts(provider, model, M, PEAK);
    want.forEach((v, i) => expect(parts(r)[i], model).toBeCloseTo(v, 9));
    expect(r?.estimated, model).toBe(true);
    expect(costUsd(provider, model, M, PEAK), model).toBeNull();
  }
  expect(priceParts('antigravity', 'claude-opus-5-5', M, PEAK)).toEqual(priceParts('claude', 'claude-opus-5-5', M, PEAK));
  expect(priceParts('antigravity', 'claude-opus-5-5', M, PEAK)?.estimated).toBe(true);
  expect(costUsd('antigravity', 'claude-opus-5-5', M, PEAK)).toBeNull();
  expect(priceParts('antigravity', 'gemini-9', M, PEAK)).toBeNull();
});

it('走密钥的 Gemini 是真花的钱', () => {
  expect(priceParts('api-x', 'gemini-4-neon', M, PEAK)?.estimated).toBe(false);
  expect(costUsd('api-x', 'gemini-4-neon', M, PEAK)).toBeCloseTo(21.15, 9);
});

it('额度读数带窗口多长：Claude 按名字认，Codex 用它报的分钟数', () => {
  const info = (rateLimitType: string) => ({ status: 'allowed', rateLimitType, utilization: 0.5, resetsAt: 1795000000 });
  expect(claudeQuota(info('five_hour'))[0]).toMatchObject({ window: 'five_hour', windowMins: 300, usedPct: 50 });
  expect(claudeQuota(info('seven_day'))[0]?.windowMins).toBe(10080);
  expect(claudeQuota(info('seven_day_opus'))[0]?.windowMins).toBe(10080);
  expect(claudeQuota(info('overage'))[0]?.windowMins).toBeNull();
  expect(claudeQuota({ status: 'allowed', rateLimitType: 'five_hour' })).toEqual([]);
  // 真 claude 2.1.330 录的：顶上没有 utilization，各窗口的读数在 unifiedWindows 里。
  const real = { status: 'allowed', resetsAt: 1796382600, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.37, resetsAt: 1796382600, status: 'allowed' }, seven_day: { utilization: 0.53, resetsAt: 1796670000, status: 'allowed' } } };
  expect(claudeQuota(real)).toEqual([
    { window: 'five_hour', windowMins: 300, usedPct: 37, resetsAt: new Date(1796382600_000).toISOString() },
    { window: 'seven_day', windowMins: 10080, usedPct: 53, resetsAt: new Date(1796670000_000).toISOString() }]);
  expect(claudeQuota({ status: 'allowed', unifiedWindows: { seven_day_overage_included: { utilization: 0.8, resetsAt: 1796670000 } } })[0]).toMatchObject({ window: 'seven_day_overage_included', windowMins: 10080, usedPct: 80 });
  expect(codexQuota({ primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1795000000 }, secondary: { usedPercent: 5, windowDurationMins: 10080 } }))
    .toMatchObject([{ window: 'primary', windowMins: 300, usedPct: 30 }, { window: 'secondary', windowMins: 10080, resetsAt: null }]);
  expect(codexQuota({ primary: { usedPercent: 1 }, secondary: null })).toMatchObject([{ window: 'primary', windowMins: null }]);
});
