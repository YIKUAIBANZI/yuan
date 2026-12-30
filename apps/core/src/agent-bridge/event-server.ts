import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { openMailbox } from './mailbox.ts';
import { event, subscribe, type Post } from './wake.ts';

type Queue = ReturnType<typeof openMailbox>['delivery'];
const request = <T extends string>(method: T) => z.object({ method: z.literal(method), params: z.unknown().optional() });
const unsubscribe = z.object({ delivery: z.object({ url: z.url() }) });
const rpcError = (code: number, message: string, data?: unknown) => Object.assign(Error(message), { code, data });

/** 小 d 那边的平台来订阅、续订、退订「有新请求」这个事件。 */
export function serveEvents(server: Server, queue: Queue, post: Post) {
  server.setRequestHandler(request('events/list'), () => ({ events: [event] }));
  server.setRequestHandler(request('events/subscribe'), async ({ params }) => {
    const sub = await subscribe(params, post).catch((e: unknown) => {
      // undici 把真正的原因放在 cause 里；整个错误对象不打，免得带出回调地址。
      const { name, message, cause } = e as Error;
      console.error('events/subscribe', name, message, cause instanceof Error ? cause.message : '');
      if (e instanceof z.ZodError) throw rpcError(-32602, 'Invalid params');
      throw rpcError(-32015, 'CallbackEndpointError', { reason: name === 'TimeoutError' ? 'timeout' : 'challenge_failed' });
    });
    queue.saveSubscription(sub);
    return { id: sub.id, refreshBefore: new Date(sub.expires).toISOString(), cursor: null, truncated: false };
  });
  server.setRequestHandler(request('events/unsubscribe'), ({ params }) => {
    const parsed = unsubscribe.safeParse(params);
    if (!parsed.success) throw rpcError(-32602, 'Invalid params');
    queue.dropSubscription(new URL(parsed.data.delivery.url).href);
    return {};
  });
}
