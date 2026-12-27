// 手机发来的请求照样走看板的 HTTP 接口：同一套会话、同一套确认令牌，core 不知道对面是手机。
import { z } from 'zod';
import type { Peer } from './room.ts';

const call = z.union([
  z.strictObject({ id: z.number().int(), cancel: z.literal(true) }),
  z.strictObject({ id: z.number().int(), method: z.enum(['GET', 'POST', 'PUT', 'PATCH']), path: z.string().max(4000), body: z.string().optional(), after: z.string().max(100).optional() }),
]);
// 手机上有的页才放行。真删（/api/privileged/memory）只能在看板里确认，永远不进这张表。
const OPEN = /^\/api\/(?:(?:meta|session|bootstrap|stream|agent\/stop|brain|brain\/chain|notebook|settings\/look)|(?:messages|conversations|bots|texts|files|looks|brain\/permits|tasks|plans|inbox|schedules|channels|ui\/(?:tasks|steps)|privileged\/(?:nonces|approvals|tasks|plans|inbox|sessions))(?:\/[^/]+)*)$/;
/** 只能看的。 */
const READ = /^\/api\/(?:profile|folders\/recent|memory\/items)$/;

export function tunnel(peer: Peer, { base, cookie, rejected }: { base: string; cookie: string; rejected: () => void }): { receive(message: unknown): void; left(): void } {
  const running = new Map<number, AbortController>();
  const answer = async (c: Exclude<z.infer<typeof call>, { cancel: true }>, signal: AbortSignal) => {
    const url = new URL(c.path, base);
    if (url.origin !== base || !(OPEN.test(url.pathname) || c.method === 'GET' && READ.test(url.pathname))) { peer.send({ id: c.id, status: 403, text: '{"error":"手机上不能做这个"}', end: true }); return; }
    const response = await fetch(url, { method: c.method, signal, headers: { Cookie: cookie, Origin: base, ...(c.body !== undefined && { 'Content-Type': 'application/json' }), ...(c.after && { 'Last-Event-ID': c.after }) }, ...(c.body !== undefined && { body: c.body }) });
    if (response.status === 401) rejected();
    const type = response.headers.get('content-type') ?? '';
    if (type.startsWith('text/event-stream') && response.body) {
      peer.send({ id: c.id, status: response.status });
      const decoder = new TextDecoder();
      for await (const chunk of response.body) peer.send({ id: c.id, text: decoder.decode(chunk, { stream: true }) });
      peer.send({ id: c.id, end: true });
    } else if (type.includes('json')) peer.send({ id: c.id, status: response.status, text: await response.text(), end: true });
    else peer.send({ id: c.id, status: response.status, data: Buffer.from(await response.arrayBuffer()).toString('base64'), end: true });
  };
  return {
    receive(message) {
      const c = call.parse(message);
      if ('cancel' in c) { running.get(c.id)?.abort(); return; }
      const abort = new AbortController();
      running.set(c.id, abort);
      void answer(c, abort.signal).catch((error: unknown) => {
        if (!abort.signal.aborted) peer.send({ id: c.id, status: 502, text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }), end: true });
      }).finally(() => running.delete(c.id));
    },
    left() { for (const abort of running.values()) abort.abort(); },
  };
}
