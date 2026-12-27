import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';

// 假 Anthropic Messages 端点：真端口，事件顺序照官方流式文档；报错体里放一段上游原文，测它不漏给主人。
export const UPSTREAM_TEXT = 'upstream says: invalid x-api-key sk-ant-half';
export type AnthropicStep = { status?: number; text?: string };

export async function startFakeAnthropic() {
  const requests: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const plan: AnthropicStep[] = [];
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(Buffer.from(chunk as Uint8Array));
    requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(body).toString() });
    const step = plan.shift() ?? {};
    if (step.status && step.status !== 200) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: UPSTREAM_TEXT } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake-claude', content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (const char of step.text ?? 'Anthropic 回复') send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: char } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('假 Anthropic 监听失败');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, plan,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}
