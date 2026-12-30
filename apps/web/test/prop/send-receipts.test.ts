import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MessagesResponse, RecordedResponse } from '@yuan/shared';
import { Yuan } from '../../../core/src/agent/yuan.ts';
import { createHttpApp, StreamHub } from '../../../core/src/http/server.ts';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { MemoryWriter } from '../../../core/src/memory/writer.ts';
import { boardClient, testConfig } from '../../../core/test/helpers.ts';
import { forAll } from '../../../core/test/prop/kit.ts';
import { localKey } from '../../src/board/use-chat.ts';
import { chatReducer, initialState, type ChatState } from '../../src/chat-state.ts';

async function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-receipts-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'UTC' });
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  // 这条性质只看落盘和读出，不让元真去回话。
  yuan.kick = () => {};
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan, hub: new StreamHub(), port: () => config.http.port });
  const get = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
  const done = async () => { await yuan.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { ledger, get, done };
}
let r: Awaited<ReturnType<typeof rig>>;
beforeAll(async () => { r = await rig(); });
afterAll(async () => { await r.done(); });

it('不管回执丢了还是请求丢了、怎么重发和刷新页面：一个号只落一条，读回来后本地那条不再显示', async () => {
  let lost = 0; let reloads = 0; let ids = 0;
  const all = new Set<string>();
  type Op = { kind: 'send' | 'retry' | 'reload' | 'read'; net: 'ok' | 'noReply' | 'noRequest'; pick: number; text: string };
  await forAll((d): Op[] => d.list((e) => ({ kind: e.pick(['send', 'send', 'retry', 'retry', 'reload', 'read'] as const), net: e.pick(['ok', 'noReply', 'noRequest'] as const), pick: e.int(0, 5), text: e.pick(['好', '再说一遍', 'hi']) }), 1, 8), async (ops) => {
    r.ledger.db.exec('DELETE FROM inbound');
    let state: ChatState = initialState;
    const landed = new Set<string>(); const sent: { localId: string; text: string }[] = [];
    const post = async (localId: string, text: string, net: Op['net']) => {
      state = chatReducer(state, { type: 'sendStart', localId, text });
      if (net !== 'noRequest') {
        const res = await r.get('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, client_id: localId }) });
        expect(res.status).toBe(202);
        landed.add(localId);
        if (net === 'ok') { state = chatReducer(state, { type: 'sendOk', localId, eventId: ((await res.json()) as RecordedResponse).event_id }); return; }
      }
      lost++;
      state = chatReducer(state, { type: 'sendFail', localId, state: 'unconfirmed' });
    };
    const read = async () => { state = chatReducer(state, { type: 'latest', snapshot: (await (await r.get('/api/messages?limit=200')).json()) as MessagesResponse }); };
    for (const op of ops) {
      if (op.kind === 'send') { const localId = localKey(); expect(all.has(localId)).toBe(false); all.add(localId); ids++; sent.push({ localId, text: op.text }); await post(localId, op.text, op.net); }
      else if (op.kind === 'retry' && sent.length) { const s = sent[op.pick % sent.length] as (typeof sent)[number]; await post(s.localId, s.text, op.net); }
      // 刷新：只剩记在本机的没发完的话。
      else if (op.kind === 'reload') { state = { ...initialState, outbox: state.outbox }; reloads++; }
      else await read();
      const rows = r.ledger.db.prepare('SELECT platform_msg_id AS id FROM inbound').all() as { id: string }[];
      expect(rows.map((x) => x.id).sort()).toEqual([...landed].sort());
    }
    await read();
    expect(state.outbox.map((o) => o.localId).filter((id) => landed.has(id))).toEqual([]);
  }, { runs: 60 });
  expect(lost).toBeGreaterThan(60);
  expect(reloads).toBeGreaterThan(20);
  expect(ids).toBeGreaterThan(60);
});
