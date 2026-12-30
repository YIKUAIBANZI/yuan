import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { ChannelsResponse } from '@yuan/shared';
import { createWeixin } from '../../src/channels/weixin.ts';
import { createCore } from '../../src/start.ts';
import { startFakeLLM } from '../fakes/fake-llm.ts';
import { startFakeWeixin } from '../fakes/weixin-server.ts';
import { boardClient, testConfig, waitFor } from '../helpers.ts';
import { everyOne, product } from './kit.ts';

const slow = fileURLToPath(new URL('../fakes/fake-slow-mcp.ts', import.meta.url));
const OWNER = 'o9cq80_banz@im.wechat';

type Case = { interrupted: boolean; when: 'before' | 'after'; readyMs: number; sendMs: number };

async function scenario({ interrupted, when, readyMs, sendMs }: Case) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-law-'));
  const llm = await startFakeLLM();
  const wx = await startFakeWeixin();
  testConfig(dataDir, llm.baseUrl);
  const mcp = (gate: string) => writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { fake: { command: process.execPath, args: [slow, gate] } } }));
  let port = 0;
  const start = () => { port = 0; return createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0,
    channels: [() => createWeixin({ apiBase: wx.url, cdnBase: wx.cdn })], output: (text) => { port ||= Number(/:(\d+)（绑定/.exec(text)?.[1] ?? 0); } }); };
  const open = join(dataDir, 'open'); writeFileSync(open, '');
  if (interrupted) {
    mcp(open);
    llm.plan.push({ hang: true });
    const first = await start();
    const client = await boardClient(dataDir, port);
    await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '看板上被打断的话' }) });
    await waitFor(() => llm.requests.length === 1);
    await first.close();
  }
  const gate = join(dataDir, 'gate'); mcp(gate);
  const starting = start();
  try {
    await waitFor(() => port > 0);
    const client = await boardClient(dataDir, port);
    const weixin = async () => ((await (await client('/api/channels')).json()) as ChannelsResponse).channels.find((c) => c.id === 'weixin');
    // 工具还没连完，这时就要能要到码、连上。
    const login = await client('/api/channels/weixin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const scannable = login.ok && (await weixin())?.state === 'needs_scan';
    wx.confirm(OWNER);
    await waitFor(async () => (await weixin())?.state === 'connected', 5000);
    const release = () => writeFileSync(gate, '');
    if (when === 'after') { await sleep(readyMs); release(); await starting; }
    await sleep(sendMs);
    const id = wx.pushText(OWNER, '微信里说的话');
    wx.repush(id);
    const stored = () => { const db = new Database(join(dataDir, 'ledger.db'), { readonly: true }); try { return db.prepare("SELECT processed, turn_id FROM inbound WHERE body='微信里说的话'").all() as { processed: number; turn_id: string }[]; } finally { db.close(); } };
    let early = 0;
    // 工具还没到齐、上次那轮还没收拾：这句话不能先落盘。
    if (when === 'before') { await sleep(readyMs + 600); early = stored().length; release(); }
    await release; await starting;
    await waitFor(() => wx.sent.length > 0, 5000).catch(() => undefined);
    await sleep(500);
    return { scannable, early, rows: stored(), sent: wx.sent.map((s) => s.text) };
  } finally {
    writeFileSync(gate, '');
    await (await starting).close();
    await wx.close(); await llm.close();
  }
}

it('外部工具连多久都不耽误扫码；期间和之后来的话在收拾完被打断的轮以后恰好答一次', async () => {
  const cases: Case[] = [...product([false, true], ['before', 'after'] as const)].map(([interrupted, when], i) => ({ interrupted, when, readyMs: [700, 250, 400, 0][i] as number, sendMs: [0, 100, 50, 200][i] as number }));
  const results = await Promise.all(cases.map((c) => scenario(c).catch((error: unknown) => String(error))));
  expect(everyOne(cases.map((c, i) => ({ c, r: results[i] })), ({ r }) => {
    if (typeof r === 'string' || !r) throw new Error(String(r));
    expect(r.scannable).toBe(true);
    expect(r.early).toBe(0);
    expect(r.rows).toEqual([{ processed: 1, turn_id: expect.any(String) }]);
    expect(r.sent).toEqual([expect.stringContaining('本地回复')]);
  })).toBe(4);
}, 20_000);
