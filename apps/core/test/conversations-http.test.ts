import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { ConversationView, ConversationsResponse } from '@yuan/shared';
import { createCore } from '../src/start.ts';
import { fakeMac } from '../src/settings/mac-port.ts';
import { createGate, startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';

type Msg = { type: string; text: string; side?: { conv: string; title: string }; steps?: { kind: string }[] };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function boot(mac = fakeMac()) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-conv-'));
  const fake = await startFakeLLM();
  testConfig(dir, fake.baseUrl);
  // 本机「装了」kimi：扫描只看文件在不在、能不能执行；真正起的是假 agent。
  const bin = join(dir, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'kimi'), '#!/bin/sh\n'); chmodSync(join(bin, 'kimi'), 0o755);
  const log = join(dir, 'rpc.jsonl');
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH, YUAN_TEST_KEY: 'fake', ANTHROPIC_API_KEY: 'bait' }, port: 0, output: () => {}, retryDelaysMs: [0, 0, 0],
    agentDirs: [bin], mac, workerCommand: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), 'default', log] } });
  cleanups.push(async () => { await core.close(); await fake.close(); rmSync(dir, { recursive: true, force: true }); });
  const client = await boardClient(dir, core.port);
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const r = await client(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: r.status, body: r.status === 204 ? null : await r.json() as unknown };
  };
  const messages = async (conv?: string) => ((await json(`/api/messages${conv ? `?conv=${conv}` : ''}`)).body as { messages: Msg[] }).messages;
  return { dir, fake, log, json, messages };
}

it('旁聊各说各的：回复只在旁聊里，第一句当标题，收起时一句结论回主线', async () => {
  const { fake, json, messages } = await boot();
  const gate = createGate();
  fake.plan.push({ text: '旁聊里的答复', pauseAfterChars: 2, gate });
  const opened = await json('/api/conversations', 'POST', { kind: 'side', parent: 'main' });
  expect(opened.status).toBe(201);
  const side = opened.body as ConversationView;
  expect(side).toMatchObject({ kind: 'side', parent: 'main', title: '' });

  expect((await json('/api/messages', 'POST', { text: '   换个  思路想想这件事到底该怎么做才好呢', conv: side.id })).status).toBe(202);
  // 一轮开始左栏就知道它在跑。
  const row = async () => ((await json('/api/conversations')).body as ConversationsResponse).conversations.find((c) => c.id === side.id);
  await waitFor(async () => (await row())?.status === 'running');
  expect((await row())?.doing).toBeTruthy();
  gate.release();
  await waitFor(async () => (await messages(side.id)).some((m) => m.type === 'assistant_message'), 10000);
  expect((await messages(side.id)).map((m) => m.text)).toEqual(['   换个  思路想想这件事到底该怎么做才好呢', '旁聊里的答复']);
  expect(await messages()).toEqual([]);
  // 翻页只在这条对话里翻；主线翻不到旁聊的。
  const page = (await json(`/api/messages?conv=${side.id}&limit=1`)).body as { messages: Msg[]; older: boolean };
  expect(page.messages.map((m) => m.text)).toEqual(['旁聊里的答复']); expect(page.older).toBe(true);
  expect(((await json('/api/messages?limit=1')).body as { messages: Msg[] }).messages).toEqual([]);
  expect(((await json('/api/threads')).body as { threads: { id: string }[] }).threads.map((t) => t.id).filter((id) => id.startsWith('thr-cnv-'))).toEqual([]);

  const list = (await json('/api/conversations')).body as ConversationsResponse;
  expect(list.conversations[0]).toMatchObject({ id: 'main', kind: 'main', pinned: true });
  expect(list.conversations.find((c) => c.id === side.id)?.title).toBe('换个 思路想想这件事到底该怎么做才好呢'.slice(0, 20));

  fake.plan.push({ text: '定了：换个思路做。' });
  expect((await json(`/api/conversations/${side.id}/archive`, 'POST', {})).status).toBe(204);
  const back = (await messages()).filter((m) => m.type === 'assistant_message');
  expect(back).toHaveLength(1);
  expect(back[0]?.side).toEqual({ conv: side.id, title: '换个 思路想想这件事到底该怎么做才好呢'.slice(0, 20) });
  expect(back[0]?.text).not.toBe('');
  expect(((await json('/api/conversations')).body as ConversationsResponse).conversations.map((c) => c.id)).toEqual(['main']);
}, 30000);

it('没说过话的旁聊收起时不回结论', async () => {
  const { json, messages } = await boot();
  const side = (await json('/api/conversations', 'POST', { kind: 'side', parent: 'main' })).body as ConversationView;
  expect((await json(`/api/conversations/${side.id}/archive`, 'POST', {})).status).toBe(204);
  expect(await messages()).toEqual([]);
}, 30000);

it('直连对话：本机 agent 在选的文件夹里答，会话号存下，进程不带模型 key', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'yuan-conv-work-')); cleanups.push(async () => { rmSync(folder, { recursive: true, force: true }); });
  const { dir, log, json, messages } = await boot(fakeMac({ picks: [folder, null] }));
  const agents = ((await json('/api/conversations')).body as ConversationsResponse).agents;
  expect(agents.map((a) => a.id)).toEqual(['kimi']);
  // 看板选文件夹走 /api/folders/pick：选到回路径，取消 204。
  const picked = await json('/api/folders/pick', 'POST', {});
  expect(picked.status).toBe(200);
  const work = (picked.body as { path: string }).path;
  expect(work).toBe(realpathSync(work));
  expect((await json('/api/folders/pick', 'POST', {})).status).toBe(204);
  expect((await json('/api/conversations', 'POST', { kind: 'agent', agent: 'kimi', cwd: join(dir, 'nope') })).status).toBe(400);
  expect((await json('/api/conversations', 'POST', { kind: 'agent', agent: 'nobody', cwd: work })).status).toBe(400);
  const opened = await json('/api/conversations', 'POST', { kind: 'agent', agent: 'kimi', cwd: work });
  expect(opened.status).toBe(201);
  const conv = opened.body as ConversationView;
  expect(conv.agent).toMatchObject({ id: 'kimi', cwd: work });

  expect((await json('/api/messages', 'POST', { text: '看看 README', conv: conv.id })).status).toBe(202);
  await waitFor(async () => (await messages(conv.id)).some((m) => m.type === 'assistant_message'), 15000);
  const reply = (await messages(conv.id)).find((m) => m.type === 'assistant_message');
  expect(reply?.text).toContain('fake 完成，没有运行真实模型');
  expect(await messages()).toEqual([]);
  await waitFor(async () => ((await json(`/api/agent/status?conv=${conv.id}`)).body as { state: string }).state === 'idle');

  const db = new Database(join(dir, 'ledger.db'), { readonly: true });
  try { expect(db.prepare('SELECT session_id FROM conversations WHERE id=?').get(conv.id)).toEqual({ session_id: 'fake-session' }); } finally { db.close(); }
  const env = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind?: string; env?: Record<string, string> }).find((r) => r.kind === 'env')?.env ?? {};
  expect(Object.keys(env)).not.toContain('ANTHROPIC_API_KEY');
  expect(Object.keys(env)).not.toContain('YUAN_TEST_KEY');

  // 直连对话下的旁聊：同一家 agent 同一个文件夹答，收起时结论回到这条直连对话。
  const side = (await json('/api/conversations', 'POST', { kind: 'side', parent: conv.id })).body as ConversationView;
  expect(side.agent).toMatchObject({ id: 'kimi', cwd: work });
  expect((await json('/api/messages', 'POST', { text: '旁边问一句', conv: side.id })).status).toBe(202);
  await waitFor(async () => (await messages(side.id)).some((m) => m.type === 'assistant_message'), 15000);
  await waitFor(async () => ((await json(`/api/agent/status?conv=${side.id}`)).body as { state: string }).state === 'idle');
  const rpc = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: { cwd?: string; prompt?: { text?: string }[] } });
  expect(rpc.filter((r) => r.method === 'session/new').map((r) => r.params?.cwd)).toEqual([work, work]);
  const sidePrompt = rpc.filter((r) => r.method === 'session/prompt').map((r) => r.params?.prompt?.map((p) => p.text ?? '').join('')).find((t) => t?.includes('旁边问一句'));
  expect(sidePrompt).toContain('看看 README');

  // 旁聊自己挑型号：回的是它自己的，上面那条不变；下一轮按它起。
  const patched = (await json(`/api/conversations/${side.id}`, 'PATCH', { model: 'kimi-k2' })).body as ConversationView;
  expect(patched.agent?.model).toBe('kimi-k2');
  expect(((await json('/api/conversations')).body as ConversationsResponse).conversations.find((c) => c.id === conv.id)?.agent?.model).toBeNull();
  expect((await json('/api/messages', 'POST', { text: '再问一句', conv: side.id })).status).toBe(202);
  await waitFor(async () => (await messages(side.id)).filter((m) => m.type === 'assistant_message').length === 2, 15000);
  await waitFor(async () => ((await json(`/api/agent/status?conv=${side.id}`)).body as { state: string }).state === 'idle');
  const models = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: { configId?: string; value?: string } })
    .filter((r) => r.method === 'session/set_config_option' && r.params?.configId === 'model').map((r) => r.params?.value);
  expect(models).toEqual(['kimi-k2']);
  expect((await json(`/api/conversations/${side.id}/archive`, 'POST', {})).status).toBe(204);
  expect((await messages(conv.id)).filter((m) => m.side).map((m) => m.side)).toEqual([{ conv: side.id, title: '旁边问一句' }]);
  expect(await messages()).toEqual([]);

  expect((await json(`/api/conversations/${conv.id}/archive`, 'POST', {})).status).toBe(204);
  expect(((await json('/api/conversations')).body as ConversationsResponse).conversations.map((c) => c.id)).toEqual(['main']);
}, 40000);

it('不认识的对话一律 404，主线不能改不能收', async () => {
  const { json } = await boot();
  expect((await json('/api/messages?conv=cnv-nope')).status).toBe(404);
  expect((await json('/api/messages', 'POST', { text: '喂', conv: 'cnv-nope' })).status).toBe(404);
  expect((await json('/api/agent/status?conv=cnv-nope')).status).toBe(404);
  expect((await json('/api/agent/stop', 'POST', { conv: 'cnv-nope' })).status).toBe(404);
  expect((await json('/api/conversations/cnv-nope', 'PATCH', { title: 'x' })).status).toBe(404);
  expect((await json('/api/conversations/cnv-nope/archive', 'POST', {})).status).toBe(404);
  expect((await json('/api/conversations', 'POST', { kind: 'side', parent: 'cnv-nope' })).status).toBe(404);
  expect((await json('/api/conversations/main', 'PATCH', { title: 'x' })).status).toBe(400);
  expect((await json('/api/conversations/main/archive', 'POST', {})).status).toBe(400);
}, 30000);

it('旁聊在等哪一家开口，列表里带着；开口以后就没了', async () => {
  const { fake, json } = await boot();
  const { id } = (await json('/api/conversations', 'POST', { kind: 'side', parent: 'main' })).body as ConversationView;
  const brain = async () => ((await json('/api/conversations')).body as ConversationsResponse).conversations.find((c) => c.id === id)?.brain;
  expect(await brain()).toBeUndefined();
  fake.plan.push({ text: '好', delayMs: 1500 });
  await json('/api/messages', 'POST', { text: '在吗', conv: id });
  await waitFor(async () => (await brain())?.label === 'DeepSeek');
  await waitFor(async () => (await brain()) === undefined);
});
