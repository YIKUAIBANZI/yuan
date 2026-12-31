import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { watchdogSchema } from '../../src/config.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { quotaSample } from '../../src/metrics/calls.ts';
import { usageView } from '../../src/settings/usage-view.ts';
import type { SettingsDeps } from '../../src/settings/http.ts';
import { testConfig, testWorkers } from '../helpers.ts';
import { everyOne, forAll } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-usage-'));
const config = testConfig(dir, 'http://127.0.0.1:1');
const ledger = new Ledger(dir);
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
const deps = { dataDir: dir, ledger, live: { config, workers: testWorkers({}), watchdog: watchdogSchema.parse({}) }, apiModels: () => [] } as unknown as SettingsDeps;

/** Claude 的命令行可能报哪些窗口：照它自带 SDK 的类型声明读，不照我们的表抄。 */
function claudeWindows(): string[] {
  // pnpm 的布局两种：默认进 .pnpm，hoisted 装法直接在根 node_modules 下。
  const modules = fileURLToPath(new URL('../../../../node_modules/', import.meta.url));
  const hoisted = join(modules, '@anthropic-ai/claude-agent-sdk');
  const sdk = existsSync(hoisted) ? hoisted
    : join(modules, '.pnpm', readdirSync(join(modules, '.pnpm')).find((n) => n.startsWith('@anthropic-ai+claude-agent-sdk@')) as string, 'node_modules/@anthropic-ai/claude-agent-sdk');
  const types = readdirSync(sdk).filter((n) => n.endsWith('.d.ts')).map((n) => readFileSync(join(sdk, n), 'utf8')).join('\n');
  const union = /rateLimitType\??:\s*([^;]+);/.exec(types)?.[1] ?? '';
  return [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1] as string);
}
// 命令行自己的叫法：five-hour、weekly、Fable、Opus、Sonnet、extra usage。
const CLI_NAMES: Record<string, RegExp> = {
  five_hour: /^5 小时$/, seven_day: /^每周$/, seven_day_overage_included: /Fable/, seven_day_opus: /Opus/, seven_day_sonnet: /Sonnet/, overage: /^额外用量$/,
};

const add = (who: string, window: string, mins: number | null) => quotaSample(ledger, { who, window, windowMins: mins, usedPct: 10, resetsAt: null });

it('Claude 的每个窗口都用它命令行的叫法，带不带时长都一样', () => {
  const windows = claudeWindows();
  const n = everyOne(windows.flatMap((w) => [[w, null], [w, 300], [w, 10080]] as const), ([window, mins]) => {
    ledger.db.exec('DELETE FROM quota_samples');
    add('brain:claude', window, mins);
    const label = usageView(deps, { range: '7d' }).quotas[0]?.quotas[0]?.label ?? '';
    expect(CLI_NAMES[window], `CLI 新报了一个窗口 ${window}`).toBeDefined();
    expect(label).toMatch(CLI_NAMES[window] as RegExp);
  });
  expect(n).toBeGreaterThanOrEqual(18);
});

it('不管出现哪几家，Codex 固定一种颜色、Claude 固定另一种，任何两家不撞色', async () => {
  const FAMILIES = ['claude', 'codex', 'aaa', 'anthropic', 'b', 'deepseek', 'local', 'zzz', 'antigravity'];
  let both = 0; let earlier = 0;
  await forAll((d) => ({ called: d.list((e) => e.pick(FAMILIES), 0, 6), quota: d.list((e) => e.pick(FAMILIES), 0, 4), range: d.pick(['7d', '90d', '1y'] as const) }), ({ called, quota, range }) => {
    ledger.db.exec('DELETE FROM quota_samples; DELETE FROM model_calls');
    const at = new Date(Date.now() - 60_000).toISOString();
    for (const family of called) ledger.db.prepare(`INSERT INTO model_calls (role,provider,model,attempt,input_tokens,cache_hit_tokens,cache_miss_tokens,output_tokens,at) VALUES ('brain',?,'m',1,10,0,10,1,?)`).run(family, at);
    for (const family of quota) add(`brain:${family}`, 'five_hour', 300);
    const u = usageView(deps, { range });
    const tones = new Map<string, number>();
    for (const g of [...u.families, ...u.calendar.families, ...u.quotas]) { expect(tones.get(g.id) ?? g.tone).toBe(g.tone); tones.set(g.id, g.tone); }
    if (tones.has('codex')) expect(tones.get('codex')).toBe(0);
    if (tones.has('claude')) expect(tones.get('claude')).toBe(1);
    expect(new Set(tones.values()).size).toBe(tones.size);
    if (tones.has('codex') && tones.has('claude')) both++;
    if (tones.has('aaa') && (tones.has('claude') || tones.has('codex'))) earlier++;
  }, { runs: 150 });
  expect(both).toBeGreaterThan(20);
  expect(earlier).toBeGreaterThan(15);
});
