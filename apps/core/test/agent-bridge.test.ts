import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bridgeHttp } from '../src/agent-bridge/server.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, test } from 'vitest';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';

const message = { channel: 'default', kind: 'message', text: '测试', idempotency_key: 'dispatch' } as const;
const database = () => join(mkdtempSync(join(tmpdir(), 'yuan-bridge-')), 'test.sqlite');

test('租约过期重新领取，拒绝旧执行者、跨服务读写与幂等键冲突', () => {
  let now = 1000;
  const store = openMailbox(':memory:', () => now);
  try {
    const box = store.bind('muse');
    const other = store.bind('duet');
    const id = box.send(message);
    expect(box.send(message)).toEqual(id);
    expect(() => box.send({ ...message, text: '不同' })).toThrow('key_conflict');
    expect(other.list({ channel: 'default' }).messages).toHaveLength(0);
    const req = { ...id, idempotency_key: 'a', lease_sec: 1 };
    expect(() => other.claim(req)).toThrow('message_not_found');
    const first = box.claim(req);
    expect(box.claim(req)).toEqual(first);
    expect(box.list({ channel: 'default' }).messages).toHaveLength(0);
    now += 1000;
    expect(box.list({ channel: 'default' }).messages).toHaveLength(1);
    const second = box.claim({ ...req, idempotency_key: 'b' });
    expect(() => box.claim(req)).toThrow('lease_expired');
    const update = { ...id, idempotency_key: 'p', text: '收到', lease_id: second.lease_id };
    expect(() => box.update({ ...update, lease_id: first.lease_id })).toThrow('lease_expired');
    box.update(update);
    expect(box.update(update).duplicate).toBe(true);
    expect(() => box.update({ ...update, text: '改写' })).toThrow('key_conflict');
    box.update({ ...update, status: 'needs_user', idempotency_key: 'end' });
    expect(box.inspect(id.message_id).state).toBe('needs_user');
  } finally { store.close(); }
});

test('30 条分页与频道隔离，重启保留租约与终态', () => {
  const path = database();
  let store = openMailbox(path);
  try {
    const box = store.bind('duet');
    const ids = Array.from({ length: 30 }, (_, i) => box.send({ ...message, idempotency_key: String(i) }));
    box.send({ ...message, channel: 'other' });
    const page = (since_cursor: number) => box.list({ channel: 'default', since_cursor }).messages;
    expect([...page(0), ...page(10), ...page(20)]).toMatchObject(ids);
    const id = ids[0];
    if (!id) throw new Error('未派发');
    const lease = box.claim({ ...id, idempotency_key: 'claim' });
    store.close();
    store = openMailbox(path);
    const again = store.bind('duet');
    again.update({ ...id, lease_id: lease.lease_id, idempotency_key: 'reply', status: 'failed', text: '失败' });
    store.close();
    store = openMailbox(path);
    expect(store.bind('duet').inspect(id.message_id).state).toBe('failed');
  } finally { store.close(); }
});

test('两个独立 stdio MCP 进程争抢，进度与最终回执只入库一次', async () => {
  const path = database();
  const store = openMailbox(path);
  const box = store.bind('dots');
  const id = box.send(message);
  const clients = [0, 1].map(i => new Client({ name: 'test-' + i, version: '1' }));
  const script = fileURLToPath(new URL('../scripts/agent-bridge.ts', import.meta.url));
  try {
    await Promise.all(clients.map(client => client.connect(new StdioClientTransport({
      command: process.execPath, args: [script, path, 'dots', 'stdio'],
    }))));
    const client = clients[0];
    if (!client) throw new Error('客户端未创建');
    expect((await client.listTools()).tools).toHaveLength(6);
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
    store.pairing.start('dots');
    const status = (await call('get_bridge_status')).content as { text: string }[];
    if (!status[0]) throw new Error('无状态');
    const { challenge } = JSON.parse(status[0].text);
    const pairing = { challenge, name: '小七', greeting: '本机已连接' };
    expect((await call('confirm_pairing', pairing)).isError).toBeFalsy();
    expect((await call('confirm_pairing', pairing)).isError).toBe(true);
    expect(store.pairing.contact('dots')).toMatchObject({ state: 'verified', name: '小七' });
    expect((await call('list_pending_messages', { channel: 'default' })).content).toMatchObject([{ text: expect.stringContaining(id.message_id) }]);
    const results = await Promise.all(clients.map((c, i) => c.callTool({
      name: 'claim_message', arguments: { ...id, idempotency_key: 'worker-' + i },
    })));
    expect(results.filter(r => r.isError)).toHaveLength(1);
    const content = results.find(r => !r.isError)?.content as { text: string }[] | undefined;
    if (!content?.[0]) throw new Error('未领取');
    const { lease_id } = JSON.parse(content[0].text);
    const update = { ...id, lease_id, text: '处理中', idempotency_key: 'p' };
    expect((await call('report_progress', update)).isError).toBeFalsy();
    const final = { ...update, text: '完成', status: 'done', idempotency_key: 'r' };
    for (let i = 0; i < 2; i++) expect((await call('reply_message', final)).isError).toBeFalsy();
    expect((await call('reply_message', { ...final, idempotency_key: 'late' })).isError).toBe(true);
    expect(box.inspect(id.message_id)).toMatchObject({ state: 'done', updates: [{ text: '处理中' }, { text: '完成' }] });
  } finally {
    await Promise.all(clients.map(c => c.close()));
    store.close();
  }
});

test('HTTP MCP 使用宿主认证身份，拒绝匿名并忽略 URL 中伪造的服务名', async () => {
  const store = openMailbox(':memory:');
  const client = new Client({ name: 'test', version: '1' });
  const handle = bridgeHttp(store, req => req.headers.get('authorization') === 'Bearer test-only' ? 'muse' : undefined);
  const url = new URL('http://localhost/mcp?provider=dots');
  try {
    expect((await handle(new Request(url, { method: 'POST' }))).status).toBe(401);
    const id = store.bind('muse').send(message);
    store.bind('dots').send({ ...message, text: '隔离内容' });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: 'Bearer test-only' } },
      fetch: (input, init) => handle(new Request(input, init)),
    }));
    const result = await client.callTool({ name: 'list_pending_messages', arguments: { channel: 'default' } });
    expect(JSON.stringify(result)).toContain(id.message_id);
    expect(JSON.stringify(result)).not.toContain('隔离内容');
  } finally {
    await client.close();
    store.close();
  }
});

test('配对只接受当前信箱的一次有效回信，过期和断开后停止领取', () => {
  let now = 1;
  const store = openMailbox(':memory:', () => now);
  try {
    const p = store.pairing;
    p.start('dots');
    const challenge = p.challenge('dots');
    if (!challenge) throw new Error();
    const ack = { challenge, name: '小七', greeting: '收到' };
    expect(() => p.confirm('muse', ack)).toThrow();
    expect(() => p.confirm('dots', { ...ack, avatar: 'https://example.org/avatar.png' })).toThrow();
    expect(() => store.bind('dots').list({ channel: 'default' })).toThrow('pairing_required');
    now += 300000;
    expect(() => p.confirm('dots', ack)).toThrow();
    p.start('dots');
    const next = p.challenge('dots');
    if (!next) throw new Error();
    expect(() => p.confirm('dots', ack)).toThrow();
    p.confirm('dots', { ...ack, challenge: next });
    expect(() => p.confirm('dots', { ...ack, challenge: next })).toThrow();
    expect(p.contact('dots')).toMatchObject({ state: 'verified', name: '小七' });
    now += 86400000;
    expect(p.contact('dots').state).toBe('expired');
    expect(() => store.bind('dots').list({ channel: 'default' })).toThrow('pairing_required');
    p.disconnect('dots');
    expect(p.contact('dots')).toMatchObject({ state: 'disconnected', name: '小七' });
    expect(p.edit('dots', { name: '假名' })).toBe(false);
  } finally { store.close(); }
});
