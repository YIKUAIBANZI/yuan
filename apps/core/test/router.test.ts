import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CoreEvent } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { recordRedactions } from '../src/ledger/redactions.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { viewOrder } from '../src/agent/view.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { startFakeLLM, createGate } from './fakes/fake-llm.ts';
import { present, jsonLines, testConfig, waitFor } from './helpers.ts';

let dataDir: string;
let fake: Awaited<ReturnType<typeof startFakeLLM>>;
let ledger: Ledger;
let writer: MemoryWriter;
let router: Yuan;
let events: CoreEvent[];
let config: ReturnType<typeof testConfig>;
const key = 'fake-explicit-key-only';
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-router-')); fake = await startFakeLLM();
  config = testConfig(dataDir, fake.baseUrl); ledger = new Ledger(dataDir);
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: config.timezone,
    onRedact: (id, source, hits) => recordRedactions(ledger, id, source, hits) }); events = [];
});
afterEach(async () => {
  await router?.close(); ledger.close(); await fake.close(); rmSync(dataDir, { recursive: true, force: true });
});
function make(options: Partial<ConstructorParameters<typeof Yuan>[0]> = {}) {
  router = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: key, DEEPSEEK_API_KEY: 'bait-key' },
    emit: (event) => { events.push(event); }, retryDelaysMs: [0, 0, 0], fillModel: async () => '{"ops":[]}', activityModel: async () => '{}', ...options });
  return router;
}
function send(text: string) { const event = writer.user(text); ledger.recordUser(event); router.kick(); return event; }
function done() { return events.filter((e) => e.type === 'chat.done').map((e) => e.data); }
function request(n: number) { return JSON.parse(present(fake.requests[n]).body) as { model: string; messages: { role: string; content: string }[]; thinking?: unknown }; }
function logs() {
  return readdirSync(join(dataDir, 'logs')).flatMap((name) => jsonLines(join(dataDir, 'logs', name))).filter((l) => l.type !== 'context' && l.type !== 'recents_fill' && l.type !== 'activity_write_failed');
}
// 本轮背景贴在第一条来话前面；比对主人原话时先揭掉它。
const said = (n: number) => request(n).messages.map((m) => m.content.replace(/^<元·本轮背景>\n[\s\S]*?\n<\/元·本轮背景>\n\n/, ''));

it('原样回放录制经 pi-ai/Agent 得 hit=1408、miss=168、output=2，key 显式传且不落盘', async () => {
  fake.plan.push({ rawSSE: readFileSync(new URL('./fixtures/deepseek-flash-stream.sse', import.meta.url), 'utf8') });
  make(); send('敏感中文问题'); await router.settled();
  expect(done()).toEqual([expect.objectContaining({ ok: true, text: '2。' })]);
  expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${key}`);
  expect(request(0).thinking).toEqual({ type: 'disabled' });
  expect(logs()).toEqual([expect.objectContaining({ input_tokens: 1576, cache_hit_tokens: 1408, cache_miss_tokens: 168, output_tokens: 2,
    attempt: 1, stop_reason: 'stop', duration_ms: expect.any(Number), ttft_ms: expect.any(Number) })]);
  expect(JSON.stringify(logs())).not.toContain('敏感中文问题');
  for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
    const raw = readFileSync(join(entry.parentPath, entry.name)).toString();
    expect(raw).not.toContain(key); expect(raw).not.toContain('bait-key');
  }
  expect(ledger.pending()).toHaveLength(0);
});
it('推理期间两条消息插进同一轮；线路 system 和 messages 前缀逐字相同，规范顺序无插队', async () => {
  const gate = createGate(); fake.plan.push({ text: '第一答', pauseAfterChars: 1, gate }, { text: '第二答' });
  make(); const u1 = send('用户一');
  await waitFor(() => events.some((e) => e.type === 'chat.delta'));
  const u2 = send('用户二'); const u3 = send('用户三');
  expect(fake.requests).toHaveLength(1); gate.release(); await router.settled();
  expect(fake.requests).toHaveLength(2); expect(done()).toHaveLength(1);
  const first = request(0); const second = request(1);
  expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(JSON.stringify(first.messages));
  expect(said(1)).toEqual([first.messages[0]?.content, '用户一', '第一答', '用户二', '用户三']);
  expect(second.messages[1]?.content).toMatch(/^<元·本轮背景>\n现场（数据，回复里不用复述）：\n<yuan_data kind="scene">/);
  const archive = readArchive(dataDir, 'mac');
  expect(viewOrder(archive).map((e) => e.text)).toEqual(['用户一', '用户二', '用户三', '第一答\n\n第二答']);
  expect(archive.filter((e) => e.type === 'assistant_message')).toEqual([
    expect.objectContaining({ inbound_ids: [u1.event_id, u2.event_id, u3.event_id] }),
  ]);
  expect(ledger.pending()).toHaveLength(0);
});
it.each([429, 500, 408, 409, 501])('%s 最多四请求，失败不落流水不标已处理；下一条带旧消息重放', async (status) => {
  fake.plan.push(...Array.from({ length: 4 }, () => ({ status })));
  make(); const old = send('失败保留'); await router.settled();
  expect(fake.requests).toHaveLength(4); expect(done()).toEqual([expect.objectContaining({ ok: false, event_id: null, text: '暂时连不上模型' })]);
  expect(router.status).toBe('failed'); expect(router.failureText).toBe('暂时连不上模型');
  expect(ledger.pending().map((r) => r.id)).toEqual([old.event_id]); expect(readArchive(dataDir, 'mac')).toHaveLength(1);
  expect(logs()).toHaveLength(4); expect(logs()[0]).toMatchObject({ error_status: status });
  const newer = send('恢复再问'); await router.settled();
  expect(fake.requests).toHaveLength(5); expect(said(4).slice(-2)).toEqual(['失败保留', '恢复再问']);
  expect(ledger.pending()).toHaveLength(0); expect(router.failureText).toBeUndefined();
  expect(readArchive(dataDir, 'mac').at(-1)).toMatchObject({ inbound_ids: [old.event_id, newer.event_id] });
});
it.each([[401, '模型 key 无效'], [402, '模型账户余额不足']] as const)('%s 不重试，备用为 null 时直接失败并说明原因', async (status, text) => {
  fake.plan.push({ status }); make(); const old = send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(1); expect(done()[0]).toMatchObject({ ok: false, event_id: null, text });
  expect(router.failureText).toBe(text); expect(ledger.pending().map((r) => r.id)).toEqual([old.event_id]);
});
it.each([401, 402] as const)('主档 %s 切备用，备用成功就正常回复', async (status) => {
  config.models.fallback = { provider: 'local', model: 'backup' };
  fake.plan.push({ status }, { text: '备用回复' }); make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(2); expect(done()[0]).toMatchObject({ ok: true, text: '备用回复' });
  expect(router.failureText).toBeUndefined();
});
it('主档 401、备用 5xx 耗尽：仍说 key 无效，因为那才是要处理的事', async () => {
  config.models.fallback = { provider: 'local', model: 'backup' };
  fake.plan.push({ status: 401 }, ...Array.from({ length: 4 }, () => ({ status: 500 }))); make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(5); expect(done()[0]).toMatchObject({ ok: false, text: '模型 key 无效' });
});
it('主档 5xx 耗尽、备用 402：说余额不足', async () => {
  config.models.fallback = { provider: 'local', model: 'backup' };
  fake.plan.push(...Array.from({ length: 4 }, () => ({ status: 500 })), { status: 402 }); make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(5); expect(done()[0]).toMatchObject({ ok: false, text: '模型账户余额不足' });
});
it('主档失败后切备用档，备用也最多四次，model 可核对', async () => {
  config.models.fallback = { provider: 'local', model: 'backup', thinking: 'off' };
  fake.plan.push(...Array.from({ length: 4 }, () => ({ status: 500 })), ...Array.from({ length: 3 }, () => ({ status: 429 })), { text: '备用回复' });
  make(); send('问题'); await router.settled();
  expect(fake.requests.map((_, i) => request(i).model)).toEqual([...Array<string>(4).fill('deepseek-flash'), ...Array<string>(4).fill('backup')]);
  expect(done()[0]).toMatchObject({ ok: true, text: '备用回复' });
});
it('无首 delta 超时用 abort 重试；默认常量为 30 秒', async () => {
  fake.plan.push({ hang: true }, { text: '恢复' }); make({ streamIdleTimeoutMs: 100 }); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(2); expect(done()[0]?.ok).toBe(true);
  expect(logs()[0]).toMatchObject({ stop_reason: 'aborted', ttft_ms: null });
});
it('首字之后流卡住同样超时重试，不会一直挂着', async () => {
  fake.plan.push({ text: '半句卡住', pauseAfterChars: 2, gate: createGate() }, { text: '恢复' });
  make({ streamIdleTimeoutMs: 100 }); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(2);
  expect(done()).toEqual([expect.objectContaining({ ok: true, text: '恢复' })]);
  expect(logs()[0]).toMatchObject({ stop_reason: 'aborted', ttft_ms: expect.any(Number) });
});
it.each(['', ' \n'])('正常结束但内容为空（%j）不发布，重试后才发布', async (text) => {
  fake.plan.push({ text }, { text: '恢复' }); make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(2);
  expect(readArchive(dataDir, 'mac').filter((e) => e.type === 'assistant_message').map((e) => e.text)).toEqual(['恢复']);
});
it('一直返回空内容算失败，流水不写空回复，消息保留', async () => {
  fake.plan.push(...Array.from({ length: 4 }, () => ({ text: '' }))); make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(4); expect(done()[0]).toMatchObject({ ok: false, text: '暂时连不上模型' });
  expect(readArchive(dataDir, 'mac')).toHaveLength(1); expect(ledger.pending()).toHaveLength(1);
});
it('失败的部分 delta 重试从 offset=0 重新覆盖', async () => {
  const raw = readFileSync(new URL('./fixtures/deepseek-flash-stream.sse', import.meta.url), 'utf8');
  fake.plan.push({ rawSSE: raw.replace('"finish_reason":"stop"', '"finish_reason":"network_error"') }, { text: '成功' });
  make(); send('问题'); await router.settled();
  const deltas = events.filter((e) => e.type === 'chat.delta').map((e) => e.data);
  expect(fake.requests).toHaveLength(2);
  expect(deltas.filter((e) => e.offset === 0)).toHaveLength(2);
  expect(done()[0]).toMatchObject({ ok: true, text: '成功' });
});

it('每轮重读 SOUL.md；配置换成 anthropic-messages 就改走 Messages 接口', async () => {
  make(); send('第一轮'); await router.settled();
  mkdirSync(join(dataDir, 'soul'), { recursive: true }); writeFileSync(join(dataDir, 'soul/SOUL.md'), '新的人设');
  send('第二轮'); await router.settled(); expect(request(1).messages[0]?.content).toContain('新的人设');
  present(config.providers.local).api = 'anthropic-messages'; send('第三轮'); await router.settled();
  expect(fake.requests[2]?.url).toMatch(/^\/v1\/messages(\?|$)/);
});
it.each(['missing', 'unconfigured', 'empty-keychain'] as const)('%s 不请求、消息保留未处理', async (mode) => {
  if (mode === 'unconfigured') config.models.router = null;
  if (mode === 'empty-keychain') present(config.providers.local).key = { source: 'keychain', service: 'yuan', account: 'fake' };
  make({ env: { DEEPSEEK_API_KEY: 'bait-key' }, runSecurity: () => ({ status: 0, stdout: ' \n' }) });
  send('问题'); await router.settled(); expect(fake.requests).toHaveLength(0); expect(ledger.pending()).toHaveLength(1);
  expect(done()[0]).toMatchObject({ ok: false, text: mode === 'unconfigured' ? '还没配置模型，消息已记录' : '模型 key 缺失，消息已记录' });
});

it('主备都耗尽后失败、没有后台定时重试', async () => {
  config.models.fallback = { provider: 'local', model: 'backup' };
  fake.plan.push(...Array.from({ length: 8 }, () => ({ status: 500 })));
  make(); send('问题'); await router.settled();
  expect(fake.requests).toHaveLength(8); expect(done().at(-1)).toMatchObject({ ok: false, text: '暂时连不上模型' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fake.requests).toHaveLength(8); expect(ledger.pending()).toHaveLength(1);
});

it('对账补插旧 inbound 后仍按 device_seq 选首条，不能依赖 SQLite rowid', async () => {
  const u1 = writer.user('旧消息'); const u2 = writer.user('新消息');
  ledger.recordUser(u2); ledger.recordUser(u1);
  make(); router.kick(); await router.settled();
  expect(done()[0]?.turn_id).toBe(`turn-${u1.event_id}`);
  expect(readArchive(dataDir, 'mac').at(-1)).toMatchObject({ inbound_ids: [u1.event_id, u2.event_id], parent_event_id: u2.event_id });
});

it('重试按可变批重建：失败那次插进来的两条进下一次 attempt，offset 重新从零', async () => {
  const gate = createGate();
  fake.plan.push({ text: '半句', pauseAfterChars: 1, gate, finishReason: 'network_error' }, { text: '一并回答' });
  make(); const u1 = send('用户一'); await waitFor(() => events.some((e) => e.type === 'chat.delta'));
  const u2 = send('用户二'); const u3 = send('用户三'); gate.release(); await router.settled();
  expect(fake.requests).toHaveLength(2);
  expect(said(1).slice(1)).toEqual(['用户一', '用户二', '用户三']);
  expect(events.filter((e) => e.type === 'chat.delta' && e.data.offset === 0)).toHaveLength(2);
  expect(readArchive(dataDir, 'mac').filter((e) => e.type === 'assistant_message')).toEqual([
    expect.objectContaining({ text: '一并回答', inbound_ids: [u1.event_id, u2.event_id, u3.event_id] }),
  ]);
});
