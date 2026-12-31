// 手机发来的请求照样走看板的 HTTP 接口：同一套会话、同一套确认令牌，core 不知道对面是手机。
import { setImmediate as breathe } from 'node:timers/promises';
import { z } from 'zod';
import { toLocal } from '../to-local.ts';
import type { Peer } from './room.ts';

const call = z.union([
  z.strictObject({ id: z.number().int(), cancel: z.literal(true) }),
  z.strictObject({ id: z.number().int(), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().max(4000), body: z.string().optional(), after: z.string().max(100).optional() }),
]);
// 手机上有的页才放行。真删（/api/privileged/memory）只能在看板里确认，永远不进这张表。
const OPEN = /^\/api\/(?:(?:meta|session|bootstrap|stream|agent\/stop|brain|brain\/chain|notebook|settings\/look)|(?:messages|conversations|bots|texts|files|looks|brain\/permits|tasks|plans|inbox|schedules|channels|ui\/(?:tasks|steps)|privileged\/(?:nonces|approvals|tasks|plans|inbox|sessions))(?:\/[^/]+)*)$/;
/** 只能看的。 */
const READ = /^\/api\/(?:profile|folders\/recent|memory\/items)$/;
/** 设置只开这几样，连方法一起列。登录新账号、填密钥、执行权限只在电脑上。 */
const SETTINGS: Record<string, RegExp> = {
  GET: /^\/api\/(?:pulse|settings\/(?:mcp|mcp\/logo\/[^/]+|notify|owner|rules|usage|devices|mac))$/,
  PATCH: /^\/api\/pulse$/,
  PUT: /^\/api\/settings\/(?:mcp\/[^/]+\/tools|notify\/(?:report|channels)|owner|usage\/limits|mac)$/,
  POST: /^\/api\/settings\/(?:mcp\/[^/]+\/disconnect|rules)$/,
  DELETE: /^\/api\/settings\/rules\/[^/]+$/,
};
type Call = Exclude<z.infer<typeof call>, { cancel: true }>;
const allowed = (c: Call, path: string) => (c.method !== 'DELETE' && OPEN.test(path)) || (c.method === 'GET' && READ.test(path))
  // 同一个地址还管着开机自启，手机上只能改「接通电源时不休眠」。
  || (SETTINGS[c.method]?.test(path) === true && (c.method !== 'PUT' || path !== '/api/settings/mac' || Object.keys(JSON.parse(c.body ?? '{}') as object).join() === 'awake_plugged'));
/** 中继一帧有上限，超了整条连接被断，所以文件切开发；手机按收到的先后接起来。 */
const CHUNK = 1024 * 1024;
/** 两头都要整份放在内存里，再大手机上的应用会被系统关掉。 */
const MAX_BODY = 200 * 1024 * 1024;

export function tunnel(peer: Peer, { base, cookie, rejected }: { base: string; cookie: string; rejected: () => void }): { receive(message: unknown): void; left(): void } {
  const running = new Map<number, AbortController>();
  const answer = async (c: Call, signal: AbortSignal) => {
    const url = new URL(c.path, base);
    if (url.origin !== base || !allowed(c, url.pathname)) { peer.send({ id: c.id, status: 403, text: '{"error":"手机上不能做这个"}', end: true }); return; }
    const response = await fetch(url, { ...toLocal, method: c.method, signal, headers: { Cookie: cookie, Origin: base, ...(c.body !== undefined && { 'Content-Type': 'application/json' }), ...(c.after && { 'Last-Event-ID': c.after }) }, ...(c.body !== undefined && { body: c.body }) });
    if (response.status === 401) rejected();
    if (Number(response.headers.get('content-length')) > MAX_BODY) {
      await response.body?.cancel();
      peer.send({ id: c.id, status: 413, text: '{"error":"文件太大，请在电脑上查看"}', end: true });
      return;
    }
    const type = response.headers.get('content-type') ?? '';
    if (type.startsWith('text/event-stream') && response.body) {
      peer.send({ id: c.id, status: response.status });
      const decoder = new TextDecoder();
      for await (const chunk of response.body) peer.send({ id: c.id, text: decoder.decode(chunk, { stream: true }) });
      peer.send({ id: c.id, end: true });
    } else if (type.includes('json')) peer.send({ id: c.id, status: response.status, text: await response.text(), end: true });
    else {
      const bytes = Buffer.from(await response.arrayBuffer());
      for (let at = 0; ; at += CHUNK) {
        const end = at + CHUNK >= bytes.length;
        peer.send({ id: c.id, ...(at === 0 && { status: response.status }), data: bytes.subarray(at, at + CHUNK).toString('base64'), ...(end && { end: true }) });
        if (end) break;
        // 压缩和加密是同步的，几十兆一口气做完会卡住整个元；手机不等了也从这里停。
        await breathe();
        signal.throwIfAborted();
      }
    }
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
