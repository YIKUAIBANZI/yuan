import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { OPENER_HEAD } from '../../src/bots/opener.ts';

/** 回完话后台补记的请求（系统提示以「你替元补记」开头）：不进请求列表、不吃剧本，直接回空。 */
export const isFillRequest = (body: string) => body.includes('你替元补记');
export const FILL_EMPTY = '{"ops":[]}';
/** 收尾后写活动日志的请求：同样不进列表、不吃剧本；回空对象，标题和结果就留着代码那版。要测模型写的，给 activityModel。 */
export const isActivityRequest = (body: string) => body.includes('你替一个助理写活动日志');
/** 系统回复（被打断、叫停、汇报的回执交给模型改口吻，系统提示里有「你要替元给主人发一句」）：同样不进列表、不吃剧本，回空让元退回原句。 */
export const isVoiceRequest = (body: string) => body.includes('你要替元给主人发一句');
/** 交付判官（工人交活后元看一遍，系统提示以「你是元，在看工人交回来的活」开头）：同样不进列表、不吃剧本，回没有提醒。 */
export const isJudgeRequest = (body: string) => body.includes('你是元，在看工人交回来的活');
/** 开工前翻主人旧话的两问（写搜索词、挑哪几句）：同样不进列表、不吃剧本，回一条没挑中。 */
export const isPastWordsRequest = (body: string) => body.includes('你要替一张马上开工的任务') || body.includes('一张任务马上开工');
/** 到岗那一轮（最后一条 user 消息就是到岗那段话，主人还没插话）：同样不进列表、不吃剧本，回 NO_REPLY。要测到岗的把 openers 设成 true。 */
export const isOpenerRequest = (body: string) => body.includes(OPENER_HEAD)
  && JSON.stringify((JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages.findLast((m) => m.role === 'user')?.content ?? '').includes(OPENER_HEAD);

export function createGate(): { wait: Promise<void>; release: () => void } {
  let release = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}
export type FakeStep = {
  status?: number; /** 不成时平台说的那句话。 */ error?: string; /** 不成时平台给的错误码。 */ code?: string; text?: string; delayMs?: number; pauseAfterChars?: number; gate?: ReturnType<typeof createGate>;
  toolCalls?: { name: string; arguments: Record<string, unknown>; id?: string }[];
  hang?: boolean; rawSSE?: string; finishReason?: string; usage?: Record<string, unknown>;
};
export async function startFakeLLM() {
  const requests: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const plan: FakeStep[] = [];
  const fixture = readFileSync(new URL('../fixtures/deepseek-flash-stream.sse', import.meta.url), 'utf8');
  const chunks = fixture.split('\n\n').filter((s) => s.startsWith('data: {')).map((s) => JSON.parse(s.slice(6)) as {
    choices: { delta: { role?: string; content: string }; finish_reason: string | null }[]; usage: Record<string, unknown> | null;
  });
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(Buffer.from(chunk as Uint8Array));
    const text = Buffer.concat(body).toString();
    const opener = !fake.openers && isOpenerRequest(text);
    if (opener || isFillRequest(text) || isActivityRequest(text) || isVoiceRequest(text) || isJudgeRequest(text) || isPastWordsRequest(text)) {
      const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ ...chunks[0], choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage: null })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse({ role: 'assistant', content: '' }) + sse({ content: opener ? 'NO_REPLY' : isVoiceRequest(text) ? '' : isJudgeRequest(text) ? '{"notes":[]}' : isPastWordsRequest(text) ? '{"queries":["没有"],"picks":[]}' : isActivityRequest(text) ? '{}' : FILL_EMPTY }) + sse({ content: '' }, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: text });
    const step = plan.shift() ?? {};
    const closed = new Promise<void>((resolve) => res.once('close', resolve));
    if (step.delayMs) await Promise.race([delay(step.delayMs), closed]);
    if (res.destroyed) return;
    if (step.status && step.status !== 200) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: step.error ?? 'fake provider error', ...(step.code && { code: step.code }) } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
    if (step.hang) { await closed; return; }
    if (step.rawSSE !== undefined) { res.end(step.rawSSE); return; }
    const write = (delta: { role?: string; content?: string; tool_calls?: unknown[] }, finish: string | null = null, usage: Record<string, unknown> | null = null) => {
      res.write(`data: ${JSON.stringify({ ...chunks[0], choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage })}\n\n`);
    };
    write({ role: 'assistant', content: '' });
    let count = 0;
    for (const char of step.text ?? '本地回复') {
      write({ content: char }); count++;
      if (count === step.pauseAfterChars && step.gate) await Promise.race([step.gate.wait, closed]);
      if (res.destroyed) return;
    }
    if (step.toolCalls) for (const [index, call] of step.toolCalls.entries()) {
      write({ tool_calls: [{ index, id: call.id ?? `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] });
    }
    write({ content: '' }, step.finishReason ?? (step.toolCalls?.length ? 'tool_calls' : 'stop'), step.usage ?? chunks.at(-1)?.usage ?? null);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('FakeLLM 监听失败');
  const fake: { baseUrl: string; requests: typeof requests; plan: typeof plan; openers?: boolean; close: () => Promise<void> } = { baseUrl: `http://127.0.0.1:${address.port}`, requests, plan, openers: false,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
  return fake;
}
