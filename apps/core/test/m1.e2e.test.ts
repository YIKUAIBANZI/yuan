import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { readArchive } from '../src/memory/archive.ts';
import { startFakeLLM, createGate } from './fakes/fake-llm.ts';
import { boardClient, present, saveConfig, testConfig, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const entry = fileURLToPath(new URL('../bin/yuan.mjs', import.meta.url));
let dataDir: string;
let fake: Awaited<ReturnType<typeof startFakeLLM>>;
let children: ChildProcess[];
let output: string;
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-m1-e2e-')); fake = await startFakeLLM(); children = []; output = '';
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  }
  await fake.close(); rmSync(dataDir, { recursive: true, force: true });
});
async function freePort(): Promise<number> {
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('无可用端口');
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}
function spawnCore() {
  const child = spawn(process.execPath, [entry, '--data-dir', dataDir, 'start'], {
    env: { HOME: dataDir, PATH: process.env.PATH, YUAN_TEST_KEY: 'e2e-fake-key', VITEST: 'true' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child); present(child.stdout).on('data', (chunk: Buffer) => { output += chunk.toString(); });
  present(child.stderr).on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return child;
}
it('F1/H7 真 SIGKILL：半句时杀进程，重启自己接着答，流水一问一答且事务恰好一条', async () => {
  const config = testConfig(dataDir, fake.baseUrl); config.http.port = await freePort(); saveConfig(dataDir, config);
  const gate = createGate(); fake.plan.push({ text: '正在回复尚未完成', pauseAfterChars: 3, gate });
  const first = spawnCore(); await waitFor(() => output.includes('元监听'));
  const client = await boardClient(dataDir, config.http.port);
  const streamAbort = new AbortController();
  try {
    const stream = await client(`/api/stream`, { signal: streamAbort.signal }); const reader = present(stream.body).getReader();
    const response = await client(`/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '崩溃不能丢的中文消息' }) });
    expect(response.status).toBe(202);
    let received = ''; while (!received.includes('chat.delta')) received += new TextDecoder().decode((await reader.read()).value);
    expect(readArchive(dataDir, 'mac').map((e) => e.type)).toEqual(['user_message']);
    const killed = once(first, 'exit'); first.kill('SIGKILL'); await killed;
  } finally { streamAbort.abort(); }
  fake.plan.push({ text: '这次答完了' });
  output = ''; const restarted = spawnCore(); await waitFor(() => output.includes('元监听'));
  gate.release();
  await waitFor(async () => readArchive(dataDir, 'mac').length === 2 && (await (await client(`/api/messages`)).json() as { status: string }).status === 'idle');
  const events = readArchive(dataDir, 'mac');
  expect(events.map((e) => e.type)).toEqual(['user_message', 'assistant_message']);
  expect(events[1]).toMatchObject({ text: '这次答完了', device_seq: 2, inbound_ids: [present(events[0]).event_id] });
  const ledger = new Ledger(dataDir);
  try {
    expect(ledger.pending()).toEqual([]);
    expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM replies').get()).toEqual({ n: 1 });
    expect(ledger.db.prepare('SELECT processed FROM inbound').all()).toEqual([{ processed: 1 }]);
    expect(ledger.db.prepare('SELECT status FROM turns').all()).toEqual([{ status: 'replied' }]);
  } finally { ledger.close(); }
  expect(fake.requests).toHaveLength(2); expect(output).not.toContain('e2e-fake-key');
  const exited = once(restarted, 'exit'); await platform.service.requestStop(dataDir, present(restarted.pid)); await exited;
  expect(existsSync(join(dataDir, 'run/core.lock'))).toBe(false);
});
it('CLI 非回环拒绝退出 1，start 帮助存在', async () => {
  const config = testConfig(dataDir, fake.baseUrl); config.http.bind = '0.0.0.0'; saveConfig(dataDir, config);
  const child = spawnCore(); const [code] = await once(child, 'exit');
  expect(code).toBe(1); expect(output).toContain('回环');
});
