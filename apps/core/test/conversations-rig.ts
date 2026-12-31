// 多条对话的测试底座：真 core + FakeLLM + 假 ACP agent（装作本机的 kimi）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { afterEach } from 'vitest';
import type { ConversationView } from '@yuan/shared';
import { createCore } from '../src/start.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, fakeCommand, saveConfig, testConfig, waitFor } from './helpers.ts';

export type Msg = { type: string; text: string; side?: { conv: string; title: string }; steps?: { kind: string }[] };
export type Rpc = { kind?: string; method?: string; env?: Record<string, string>; options?: Record<string, unknown> | null; params?: { cwd?: string; sessionId?: string; prompt?: { text?: string }[] } };
type Opts = { scene?: string; dir?: string; fake?: Awaited<ReturnType<typeof startFakeLLM>>; consolidate?: boolean; workers?: boolean; command?: string; noAgent?: boolean; builtins?: Parameters<typeof createCore>[0]['mcpBuiltins'] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

export async function boot(opts: Opts = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'yuan-conv-'));
  const fake = opts.fake ?? await startFakeLLM();
  const config = testConfig(dir, fake.baseUrl);
  if (opts.consolidate) { config.models.consolidate = { provider: 'local', model: 'deepseek-flash', thinking: 'off' }; saveConfig(dir, config); }
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  if (!opts.noAgent) fakeCommand(bin, 'kimi');
  if (opts.workers) {
    const workers = loadWorkers(join(dir, 'config/workers.yaml')); workers.sandbox = true;
    workers.claude = process.execPath;
    workers.completion.default_code_criteria = [];
    writeFileSync(join(dir, 'config/workers.yaml'), dump(workers));
  }
  const log = join(dir, 'rpc.jsonl');
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH, YUAN_TEST_KEY: 'fake', ANTHROPIC_API_KEY: 'bait' }, port: 0, output: () => {}, retryDelaysMs: [0, 0, 0],
    agentDirs: [bin], ...(opts.builtins && { mcpBuiltins: opts.builtins }), workerCommand: { command: opts.command ?? process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), opts.scene ?? 'default', log] } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await core.close(); } };
  cleanups.push(async () => { await close(); if (!opts.fake) await fake.close(); // Windows 上刚退的子进程还占着它的当前目录一小会儿。
    if (!opts.dir) rmSync(dir, { recursive: true, force: true, maxRetries: 20 }); });
  const client = await boardClient(dir, core.port);
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const r = await client(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: r.status, body: r.status === 204 ? null : await r.json() as unknown };
  };
  const messages = async (conv?: string) => ((await json(`/api/messages${conv ? `?conv=${conv}` : ''}`)).body as { messages: Msg[] }).messages;
  const say = (text: string, conv?: string) => json('/api/messages', 'POST', { text, ...(conv && { conv }) });
  const replies = async (conv?: string) => (await messages(conv)).filter((m) => m.type === 'assistant_message');
  const open = async (body: unknown) => (await json('/api/conversations', 'POST', body)).body as ConversationView;
  const idle = (conv: string) => waitFor(async () => ((await json(`/api/agent/status?conv=${conv}`)).body as { state: string }).state === 'idle', 15000);
  const rpc = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rpc); } catch { return []; } };
  const prompts = () => rpc().filter((r) => r.method === 'session/prompt').map((r) => r.params?.prompt?.map((p) => p.text ?? '').join('') ?? '');
  const sql = <T>(query: string, ...args: unknown[]) => { const db = new Database(join(dir, 'ledger.db'), { readonly: true }); try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); } };
  const work = join(dir, 'work'); mkdirSync(work, { recursive: true });
  return { dir, fake, log, core, close, json, messages, say, replies, open, idle, rpc, prompts, sql, work };
}
export type Rig = Awaited<ReturnType<typeof boot>>;
