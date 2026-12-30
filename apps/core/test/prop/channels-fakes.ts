// 内存里的 Telegram：不开端口、不走网络，时钟和挂起都由测试定。
export type TgPlan = (method: string) => Promise<void> | void;

export function memoryTelegram(plan: TgPlan = () => undefined) {
  const queue: unknown[] = [];
  const calls: { method: string; at: number }[] = [];
  let wake: (() => void) | undefined;
  const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
  });
  const fetch = (async (url: string, init?: { signal?: AbortSignal }) => {
    const signal = init?.signal ?? new AbortController().signal;
    const method = url.includes('/file/bot') ? 'download' : url.split('/').at(-1) as string;
    calls.push({ method, at: Date.now() });
    await Promise.race([Promise.resolve(plan(method)), aborted(signal)]);
    signal.throwIfAborted();
    if (method === 'download') return new Response('bytes');
    if (method === 'getFile') return reply({ file_path: 'f' });
    if (method === 'getUpdates') {
      if (!queue.length) await Promise.race([new Promise<void>((r) => { wake = r; }), aborted(signal)]);
      return reply(queue.splice(0));
    }
    return reply(true);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, push(update: unknown) { queue.push(update); wake?.(); } };
}
