import { createHmac, randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { dotsEvents, publicAddress } from '../src/agent-bridge/dots-events.ts';

const key = randomBytes(32);
const delivery = { mode: 'webhook', url: 'https://chatgpt.com/test', secret: 'whsec_' + key.toString('base64') };
const input = { name: 'message.created', arguments: {}, delivery };

test('only verified test events are signed, delivered once and stopped on unsubscribe', async () => {
  const sent: string[] = [];
  const sub = dotsEvents(async (_, headers, body) => {
    const id = headers['webhook-id'] ?? '';
    const data = JSON.parse(body);
    const sig = createHmac('sha256', key).update([id, headers['webhook-timestamp'], body].join('.')).digest('base64');
    expect(headers['webhook-signature']).toBe('v1,' + sig);
    if (data.type === 'verification') return JSON.stringify({ challenge: data.challenge });
    expect(data.data).toEqual({ message_id: 'test' });
    sent.push(id);
    return '';
  });
  const { id } = await sub.subscribe(input);
  expect((await sub.subscribe(input)).id).toBe(id);
  await sub.notify('old', 1);
  await sub.notify('test', Date.now());
  await sub.notify('test', Date.now());
  sub.unsubscribe(id);
  await sub.notify('other', Date.now());
  expect(sent).toEqual(['evt_test']);
});
test('rejects invalid destination and missing verification', async () => {
  const sub = dotsEvents(async () => '{}');
  for (const url of ['http://openai.com/', 'https://openai.com.invalid/', 'https://user@chatgpt.com/']) {
    await expect(sub.subscribe({ ...input, delivery: { ...delivery, url } })).rejects.toThrow('invalid_callback');
  }
  await expect(sub.subscribe(input)).rejects.toThrow('challenge_failed');
  expect(sub.active()).toBe(false);
  for (const ip of ['127.0.0.1','10.0.0.1','198.18.0.18','::1','169.254.169.254','192.168.0.1']) expect(publicAddress(ip)).toBe(false);
  expect(publicAddress('1.1.1.1')).toBe(true);
});

test('expired tunnel rejects subscriptions, read and write even after restart', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const home = mkdtempSync(join(tmpdir(), 'dots-expiry-'));
  mkdirSync(join(home, '.local/share/yuan-tunnel'), { recursive: true });
  const input = ['read_inbox', 'reply_message', 'subscribe'].map((name, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: id === 2 ? 'events/subscribe' : 'tools/call', params: { name },
  })).join('\n') + '\n';
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/dots-tunnel.ts', import.meta.url)), '1'],
    { input, encoding: 'utf8', env: { HOME: home } });
  expect(out.trim().split('\n').map(line => JSON.parse(line).error.code)).toEqual([-32001, -32001, -32001]);
});

test('verification, memory activation and unsubscribe are distinct and bounded by the test deadline', async () => {
  const stages: string[] = [];
  const trace = (stage: string) => { stages.push(stage); };
  const end = Date.now() + 60000;
  const sub = dotsEvents(async (_, __, body) => body, end);
  const result = await sub.subscribe(input, trace);
  expect(Date.parse(result.refreshBefore)).toBe(end);
  sub.unsubscribe(result.id, trace);
  expect(stages).toEqual(['challenge_started','challenge_verified','active_memory_only','unsubscribed']);
  stages.length = 0;
  await expect(dotsEvents(async () => '{}').subscribe(input, trace)).rejects.toThrow('challenge_failed');
  expect(stages).toEqual(['challenge_started']);
});

test('stdio logs subscribe arrival but never logs the callback or signing secret', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const home = mkdtempSync(join(tmpdir(), 'dots-trace-'));
  const root = join(home, '.local/share/yuan-tunnel');
  mkdirSync(root, { recursive: true });
  const url = 'https://example.invalid/private-test';
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe',
    params: { ...input, delivery: { ...delivery, url } } });
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/dots-tunnel.ts', import.meta.url)), String(Date.now()+60000)],
    { input: rpc + '\n', encoding: 'utf8', env: { HOME: home } });
  const log = readFileSync(join(root, 'methods.log'), 'utf8');
  expect(log).toMatch(/subscribe_received\n.*invalid_callback/);
  expect(log).not.toContain('challenge_started');
  expect(log + out).not.toContain(delivery.secret);
  expect(log + out).not.toContain(url);
});
