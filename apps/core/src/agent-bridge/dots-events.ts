import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { z } from 'zod';

export const event = {
  name: 'message.created', description: 'A new test message in the isolated YUAN dots inbox.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { message_id: { type: 'string' } }, required: ['message_id'], additionalProperties: false },
};
const subscription = z.object({
  name: z.literal(event.name), arguments: z.strictObject({}).default({}),
  delivery: z.object({
    mode: z.literal('webhook'), url: z.url(), secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/),
  }),
});
export function publicAddress(ip: string) {
  return isIPv4(ip) && !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.(?:0|168|88\.99)|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.(?:18|19|51\.100)|203\.0\.113|22[4-9]|2[3-5]\d)\./.test(ip);
}
async function post(url: URL, headers: Record<string,string>, body: string) {
  const { address } = await lookup(url.hostname, { family: 4 });
  if (!publicAddress(address)) throw Error('blocked_address');
  return new Promise<string>((resolve, reject) => {
    const req = request(url, {
      method: 'POST', headers, agent: false, family: 4,
      lookup: (_, __, cb) => cb(null, address, 4), signal: AbortSignal.timeout(8000),
    }, res => {
      let data = '';
      res.on('error', reject);
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 8192) res.destroy(Error('oversize'));
      });
      res.on('end', () => (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300 ? resolve(data) : reject(Error('rejected')));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// A single, short-lived test subscription. Never persist callback credentials.
type Stage = 'challenge_started' | 'challenge_verified' | 'active_memory_only' | 'unsubscribed';
export function dotsEvents(send = post, deadline = Infinity) {
  let current: { id: string; expires: number; since: number; publish: (id: string, data: unknown) => Promise<string> } | undefined;
  const attempts = new Map<string, number>();
  let busy = false;
  return {
    active: () => !!current && Date.now() < current.expires,
    unsubscribe(id: string, trace?: (stage: Stage) => void) {
      if (current?.id === id) {
        current = undefined;
        trace?.('unsubscribed');
      }
      return {};
    },
    async subscribe(input: unknown, trace?: (stage: Stage) => void) {
      if (Date.now() >= deadline) throw Error('expired');
      const { delivery } = subscription.parse(input);
      const url = new URL(delivery.url);
      const key = Buffer.from(delivery.secret.slice(6), 'base64');
      if (key.length < 24 || key.length > 64 || url.protocol !== 'https:' || url.port || url.username || url.password ||
          url.hash || !/(^|\.)(chatgpt|openai)\.com$/.test(url.hostname)) throw Error('invalid_callback');
      const id = 'sub_' + createHash('sha256').update('yuan-dots-test:message.created:{}:' + url.href).digest('hex');
      if (current && current.expires > Date.now() && current.id !== id) throw Error('occupied');
      function publish(msg: string, data: unknown) {
        const body = JSON.stringify(data);
        const ts = String(Math.floor(Date.now() / 1000));
        const signature = createHmac('sha256', key).update([msg, ts, body].join('.')).digest('base64');
        return send(url, { 'Content-Type': 'application/json', 'webhook-id': msg, 'webhook-timestamp': ts,
          'webhook-signature': 'v1,' + signature, 'X-MCP-Subscription-Id': id }, body);
      }
      const previous = current;
      const challenge = randomUUID();
      trace?.('challenge_started');
      const response = JSON.parse(await publish('verify_' + randomUUID(), { type: 'verification', challenge }));
      const echo = Buffer.from(String(response?.challenge));
      if (echo.length !== challenge.length || !timingSafeEqual(echo, Buffer.from(challenge)) || current !== previous) throw Error('challenge_failed');
      trace?.('challenge_verified');
      const expires = Math.min(deadline, Date.now() + 3600000);
      if (Date.now() >= expires) throw Error('expired');
      const since = current?.id === id && current.expires > Date.now() ? current.since : Date.now();
      current = { id, expires, since, publish };
      trace?.('active_memory_only');
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    },
    async notify(message_id: string, at: number) {
      const sub = current;
      const count = attempts.get(message_id) ?? 0;
      if (!sub || at < sub.since || Date.now() >= sub.expires || count >= 3 || busy) return;
      busy = true;
      attempts.set(message_id, count + 1);
      try {
        const eventId = 'evt_' + message_id;
        await sub.publish(eventId, { eventId, name: event.name, timestamp: new Date(at).toISOString(), data: { message_id }, cursor: null });
        attempts.set(message_id, 3);
        return true;
      } finally { busy = false; }
    },
  };
}
