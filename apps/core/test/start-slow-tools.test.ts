import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { McpResponse } from '@yuan/shared';
import { openMcp } from '../src/agent/mcp.ts';
import { createCore } from '../src/start.ts';
import { yuanFixture } from './agent-helpers.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';

const slow = fileURLToPath(new URL('./fakes/fake-slow-mcp.ts', import.meta.url));
const yaml = (gate: string) => dump({ servers: { fake: { command: process.execPath, args: [slow, gate] } } });

it('外部工具还没连上，看板已经能打开；这时说的话等工具到齐才答，不少带', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-tools-'));
  const gate = join(dataDir, 'gate');
  const llm = await startFakeLLM();
  testConfig(dataDir, llm.baseUrl);
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml(gate));
  let port = 0;
  const starting = createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0, output: (text) => { port ||= Number(/:(\d+)（绑定/.exec(text)?.[1] ?? 0); } });
  try {
    await waitFor(() => port > 0);
    const client = await boardClient(dataDir, port);
    expect((await client('/api/bootstrap')).status).toBe(200);
    const state = async () => ((await (await client('/api/settings/mcp')).json()) as McpResponse).servers[0]?.state;
    expect(await state()).toBe('connecting');
    expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '你好' }) })).ok).toBe(true);
    await waitFor(async () => (await (await client('/api/agent/status')).json() as { turn_id: string | null }).turn_id !== null);
    expect(llm.requests).toHaveLength(0);
    writeFileSync(gate, '');
    await starting;
    expect(await state()).toBe('on');
    await waitFor(() => llm.requests.length > 0);
    expect(JSON.stringify(llm.requests[0])).toContain('mcp__fake__echo');
  } finally { writeFileSync(gate, ''); await (await starting).close(); await llm.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('等工具的时候点停，马上停', async () => {
  const f = yuanFixture({ toolsReady: () => new Promise(() => undefined) });
  f.say('你好');
  await waitFor(() => f.turns().some((t) => t.status === 'running'));
  expect(await f.yuan.stop('web')).toBe('stopped');
  expect(f.fake.requests).toHaveLength(0);
});

it('还在连的时候关掉它，连上以后不会自己又开', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-off-'));
  const gate = join(dataDir, 'gate');
  testConfig(dataDir, 'http://127.0.0.1:1');
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml(gate));
  const hub = openMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  try {
    expect(hub.servers()[0]?.state).toBe('connecting');
    const off = hub.disconnect('fake');
    writeFileSync(gate, '');
    await off;
    expect(hub.servers()[0]).toMatchObject({ state: 'off', tools: [] });
  } finally { writeFileSync(gate, ''); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
