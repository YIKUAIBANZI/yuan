import { present } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { startFakeLLM, createGate } from './fakes/fake-llm.ts';
it('FakeLLM 原样回放录制，能记录原始请求并由外部 gate 放行', async () => {
  const fake = await startFakeLLM();
  try {
    const raw = readFileSync(new URL('./fixtures/deepseek-flash-stream.sse', import.meta.url), 'utf8');
    fake.plan.push({ rawSSE: raw });
    const response = await fetch(`${fake.baseUrl}/chat/completions`, { method: 'POST', body: '{"model":"fake"}' });
    expect(await response.text()).toBe(raw);
    expect(fake.requests[0]).toMatchObject({ method: 'POST', url: '/chat/completions', body: '{"model":"fake"}' });
    const gate = createGate(); fake.plan.push({ text: '半句中文', pauseAfterChars: 2, gate });
    const streamed = await fetch(`${fake.baseUrl}/chat/completions`, { method: 'POST', body: '{}' });
    const reader = present(streamed.body).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('assistant');
    gate.release();
    while (!(await reader.read()).done) { /* 排空响应。 */ }
  } finally { await fake.close(); }
});
