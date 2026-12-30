import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { event, parseSubscription, signed, verifyCallback } from './dots-events.ts';

export { event };
export type Subscription = { id: string; url: string; secret: string; expires: number };
export type Post = (url: string, headers: Record<string,string>, body: string) => Promise<string>;
const DAY_MS = 24 * 60 * 60_000;

export async function systemProxy(): Promise<string | null> {
  const { stdout } = await promisify(execFile)('/usr/sbin/scutil', ['--proxy']);
  const field = (name: string) => stdout.match(new RegExp(`^\\s*${name} : (\\S+)$`, 'm'))?.[1];
  return field('HTTPSEnable') === '1' ? `http://${field('HTTPSProxy')}:${field('HTTPSPort')}` : null;
}

// 开着代理时本机把 OpenAI 的域名解析成假地址，所以把主机名交给代理的 CONNECT 去解析。
export const postCallback: Post = async (url, headers, body) => {
  const { Agent, ProxyAgent, fetch } = await import('undici');
  const proxy = await systemProxy();
  const dispatcher = proxy ? new ProxyAgent(proxy) : new Agent();
  try {
    const res = await fetch(url, { method: 'POST', headers, body, dispatcher, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw Error('callback HTTP ' + res.status);
    return await res.text();
  } finally { await dispatcher.destroy(); }
};

export async function subscribe(input: unknown, post: Post, now = Date.now()): Promise<Subscription> {
  const { id, url, secret } = parseSubscription(input);
  await verifyCallback((msg, data) => {
    const { headers, body } = signed({ id, secret }, msg, data);
    return post(url.href, headers, body);
  });
  return { id, url: url.href, secret, expires: now + DAY_MS };
}

/** 平台按 eventId 去重，所以同一条消息重发也用同一个。 */
export async function wake(sub: Subscription, item: { message_id: string; token: string }, post: Post): Promise<void> {
  const eventId = 'evt_' + item.message_id;
  const { headers, body } = signed(sub, eventId, { eventId, name: event.name, timestamp: new Date().toISOString(),
    data: { message_id: item.token }, cursor: null });
  await post(sub.url, headers, body);
}
