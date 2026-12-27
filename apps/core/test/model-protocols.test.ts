// 整理记忆、代答、技能审查和前台大脑走同一个模型入口：两种接口格式都要走得通。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.ts';
import { delegationContext, readDecision } from '../src/agent/delegate.ts';
import { reviewSkill } from '../src/agent/skill-review.ts';
import { Ledger } from '../src/ledger/db.ts';
import { askJSON, memoryModelReady, memoryText } from '../src/memory/llm.ts';
import { startFakeAnthropic } from './fakes/fake-anthropic.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';

const close: (() => unknown)[] = [];
afterEach(async () => { for (const f of close.splice(0).reverse()) await f(); });

const FORMATS = [
  { api: 'openai-completions' as const, start: startFakeLLM, path: '/chat/completions' },
  { api: 'anthropic-messages' as const, start: startFakeAnthropic, path: '/v1/messages' },
];

describe.each(FORMATS)('$api', ({ api, start, path }) => {
  const setup = async (text: string) => {
    const fake = await start(); close.push(fake.close);
    fake.plan.push({ text });
    const provider = { api, base_url: fake.baseUrl, key: { source: 'env' as const, name: 'FAKE_KEY' } };
    const selected = { provider: 'p', model: 'fake-model' };
    const config = { timezone: 'Asia/Shanghai', providers: { p: provider }, models: { router: selected } } as unknown as Config;
    return { fake, config, env: { FAKE_KEY: 'k' } };
  };

  it('整理记忆', async () => {
    const { fake, config, env } = await setup('整理好了');
    expect(await memoryModelReady({ config, env })).toBe(true);
    expect(await memoryText({ config, env, system: '整理', prompt: '原文' })).toBe('整理好了');
    expect(fake.requests.map((r) => r.url.split('?')[0])).toEqual([path]);
    expect(JSON.parse((fake.requests[0] as { body: string }).body).temperature).toBe(api === 'openai-completions' ? 0 : undefined);
  });

  it('代答', async () => {
    const { fake, config, env } = await setup('{"decision":"answer","answer":"跟仓库叫法","basis":"命名"}');
    expect(await askJSON({ config, env, ...delegationContext('目标', '范围', '叫什么'), parse: readDecision })).toEqual({ decision: 'answer', answer: '跟仓库叫法', basis: '命名' });
    expect(fake.requests.map((r) => r.url.split('?')[0])).toEqual([path]);
  });

  it('技能审查', async () => {
    const { fake, config, env } = await setup('{"lines":[{"n":"1","basis":"did"},{"n":"2","basis":"owner"}]}');
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-protocols-'));
    const ledger = new Ledger(dataDir);
    close.push(() => rmSync(dataDir, { recursive: true, force: true }), () => ledger.db.close());
    const reviewed = await reviewSkill({ config, env, ledger, dataDir }, '先跑测试\n再提交', { owner: '再提交', did: '跑了测试' });
    expect(reviewed).toMatchObject({ ok: true, cut: [] });
    expect(fake.requests.map((r) => r.url.split('?')[0])).toEqual([path]);
  });
});
