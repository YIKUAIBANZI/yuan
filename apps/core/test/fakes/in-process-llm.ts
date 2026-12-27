import { vi } from 'vitest';
import type { startFakeLLM, FakeStep } from './fake-llm.ts';
import { FILL_EMPTY, isActivityRequest, isFillRequest, isJudgeRequest } from './fake-llm.ts';

// 无端口替身：仍由真实 SDK 序列化请求、解析 SSE，绝不访问模型服务。
export function startInProcessFakeLLM(): Awaited<ReturnType<typeof startFakeLLM>> {
  const requests: Awaited<ReturnType<typeof startFakeLLM>>['requests'] = [];
  const plan: FakeStep[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname !== 'fake-llm.invalid') throw new Error('FakeLLM拒绝非测试地址');
    const text = await request.text();
    // 补记和交付判官的请求不进请求列表、不吃剧本。
    const step = isFillRequest(text) ? { text: FILL_EMPTY } : isActivityRequest(text) ? { text: '{}' } : isJudgeRequest(text) ? { text: '{"notes":[]}' } : (requests.push({ method: request.method, url: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body: text }), plan.shift());
    if (!step || Object.keys(step).some(key => !['text', 'toolCalls', 'gate', 'status', 'error', 'usage'].includes(key))) throw new Error('FakeLLM只接受显式的text/toolCalls/gate/status/usage测试计划');
    if (step.status && step.status !== 200) return new Response(JSON.stringify({ error: { message: step.error ?? 'fake provider error' } }), { status: step.status, headers: { 'content-type': 'application/json' } });
    // 照真 fetch 响应中止信号：SDK 的 timeout 靠它生效。
    if (step.gate) await new Promise<void>((resolve, reject) => {
      const abort = () => reject(request.signal.reason ?? new DOMException('aborted', 'AbortError'));
      if (request.signal.aborted) return abort();
      request.signal.addEventListener('abort', abort, { once: true }); void step.gate?.wait.then(resolve);
    });
    const chunks: string[] = [];
    const write = (delta: object, finish_reason: string | null = null) => chunks.push(`data: ${JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash', choices: [{ index: 0, delta, finish_reason }], ...(finish_reason && step.usage ? { usage: step.usage } : {}) })}\n\n`);
    write({ role: 'assistant', content: '' });
    for (const content of step.text ?? '') write({ content });
    for (const [index, call] of (step.toolCalls ?? []).entries()) write({ tool_calls: [{ index, id: call.id ?? `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] });
    write({}, step.toolCalls?.length ? 'tool_calls' : 'stop');
    chunks.push('data: [DONE]\n\n');
    return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  return { baseUrl: 'http://fake-llm.invalid', requests, plan, close: async () => { fetch.mockRestore(); } };
}
