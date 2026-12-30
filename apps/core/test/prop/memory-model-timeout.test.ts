import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { memoryJSON, memoryText } from '../../src/memory/llm.ts';
import { startInProcessFakeLLM } from '../fakes/in-process-llm.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { testConfig } from '../helpers.ts';
import { product } from './kit.ts';

afterEach(() => vi.useRealTimers());

test('记忆模型 180 秒内答完都收得下，另给了超时就按给的算', async () => {
  const fake = startInProcessFakeLLM();
  const config = testConfig(mkdtempSync(join(tmpdir(), 'yuan-prop-timeout-')), fake.baseUrl);
  delete (config.models as Record<string, unknown>).fallback;
  vi.useFakeTimers();
  const seen = { answered: 0, cut: 0 };
  const delays = [1, 29, 31, 59, 61, 120, 179, 181, 299, 301];
  for (const [timeout, seconds, kind] of product([undefined, 30, 300], delays, ['text', 'json'] as const)) {
    const gate = createGate(); fake.plan.length = 0;
    const text = kind === 'text' ? '好' : '{"a":1}';
    fake.plan.push({ gate, text }, { gate, text });
    const options = { config, env: { YUAN_TEST_KEY: 'fake' }, ...(timeout && { timeoutMs: timeout * 1000 }) };
    let outcome = '';
    const done = (kind === 'text' ? memoryText({ ...options, system: 's', prompt: 'p' }) : memoryJSON({ ...options, prompt: 'p', parse: v => v }))
      .then(() => { outcome = 'answered'; }, () => { outcome = 'cut'; });
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    gate.release();
    await vi.advanceTimersByTimeAsync(2000_000);
    await done;
    const expected = seconds < (timeout ?? 180) ? 'answered' : 'cut';
    expect(outcome, `超时 ${timeout ?? '默认'}，${seconds} 秒答完，${kind}`).toBe(expected);
    seen[expected]++;
  }
  await fake.close();
  expect(seen).toEqual({ answered: 36, cut: 24 });
});
