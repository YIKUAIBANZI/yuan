import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { MAX_ATTACH_BYTES, MAX_ATTACH_FILES } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { recordFiles, saveInbox } from '../src/agent/attachments.ts';
import { createCore } from '../src/start.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { forgetFixture } from './forget-fixture.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let dataDir: string;
let fake: Awaited<ReturnType<typeof startFakeLLM>>;
let core: Awaited<ReturnType<typeof createCore>> | undefined;
let client: Awaited<ReturnType<typeof boardClient>>;
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-att-')); fake = await startFakeLLM(); testConfig(dataDir, fake.baseUrl);
  core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake-att-key' }, port: 0, retryDelaysMs: [0, 0, 0], output: () => {} });
  client = await boardClient(dataDir, core.port);
});
afterEach(async () => { await core?.close(); core = undefined; await fake.close(); rmSync(dataDir, { recursive: true, force: true }); });

const file = (name: string, bytes: Buffer | string = 'x') => ({ name, data: Buffer.from(bytes).toString('base64') });
const send = (body: object) => client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const history = async () => (await (await client('/api/messages')).json()) as MessagesResponse & { messages: { type: string; text: string; event_id: string; attachments?: { id: string; name: string; path: string }[] }[] };
const query = <T>(sql: string, ...args: string[]) => { const l = new Ledger(dataDir); try { return l.db.prepare(sql).all(...args) as T[]; } finally { l.db.close(); } };
const rows = () => query<{ inbound_id: string; path: string; name: string; size: number }>('SELECT * FROM inbound_files ORDER BY rowid');

it('带文件发送：202 前文件已落盘、话里有路径行、账本有行、大脑请求里看得到路径', async () => {
  const response = await send({ text: '看看这张图', files: [file('图.png', PNG)] });
  expect(response.status).toBe(202);
  const { event_id } = await response.json() as { event_id: string };
  const path = join(dataDir, 'workspace', 'inbox', '图.png');
  expect(readFileSync(path)).toEqual(PNG);
  const [row] = query<{ body: string }>('SELECT body FROM inbound WHERE id=?', event_id);
  expect(row?.body).toContain(`[收到文件] ${path}`);
  expect(rows()).toMatchObject([{ inbound_id: event_id, path, name: '图.png', size: PNG.length }]);
  await waitFor(() => fake.requests.length >= 1);
  expect(fake.requests.some(r => r.body.includes(JSON.stringify(path).slice(1, -1)))).toBe(true);
});

it('只有文件没有文字也行；文字文件都没有 400；坏 base64、坏文件名 400', async () => {
  expect((await send({ files: [file('a.txt', '内容')] })).status).toBe(202);
  expect((await send({ text: ' ', files: [] })).status).toBe(400);
  expect((await send({})).status).toBe(400);
  expect((await send({ text: 'x', files: [{ name: 'b.txt', data: '不是base64!!' }] })).status).toBe(400);
  expect((await send({ text: 'x', files: [{ name: '..', data: 'eA==' }] })).status).toBe(400);
  expect((await send({ text: 'x', files: [{ name: 'c.txt' }] })).status).toBe(400);
  expect((await send({ text: 'x', files: 'a.txt' })).status).toBe(400);
  expect(rows()).toHaveLength(1);
});

it('文件太多、单个太大、合计太大都是 413，且什么都没存', async () => {
  const many = Array.from({ length: MAX_ATTACH_FILES + 1 }, (_, i) => file(`f${i}.txt`));
  expect((await send({ text: 'x', files: many })).status).toBe(413);
  const big = file('big.bin', Buffer.alloc(MAX_ATTACH_BYTES + 1));
  expect((await send({ text: 'x', files: [big] })).status).toBe(413);
  const mid = file('mid.bin', Buffer.alloc(MAX_ATTACH_BYTES));
  expect((await send({ text: 'x', files: [mid, { ...mid, name: 'm2.bin' }, { ...mid, name: 'm3.bin' }] })).status).toBe(413);
  expect(rows()).toHaveLength(0);
  expect(readdirSync(join(dataDir, 'workspace', 'inbox'))).toEqual([]);
});

it('历史里带 attachments、正文没有路径行；raw 给回原字节和 content-type；重名存成 -2', async () => {
  await send({ text: '第一张', files: [file('同名.png', PNG)] });
  await send({ text: '第二张', files: [file('同名.png', PNG)] });
  expect(existsSync(join(dataDir, 'workspace', 'inbox', '同名-2.png'))).toBe(true);
  await waitFor(async () => (await history()).messages.filter(m => m.type === 'user_message').length === 2);
  const users = (await history()).messages.filter(m => m.type === 'user_message');
  expect(users[0]?.text).toBe('第一张');
  expect(users[0]?.attachments).toMatchObject([{ name: '同名.png' }]);
  expect(users[1]?.attachments).toMatchObject([{ name: '同名-2.png' }]);
  const raw = await client(`/api/files/${users[0]?.attachments?.[0]?.id}/raw`);
  expect(raw.status).toBe(200);
  expect(raw.headers.get('content-type')).toContain('image/png');
  expect(Buffer.from(await raw.arrayBuffer())).toEqual(PNG);
});

it('忘掉带附件的那条话：文件删了、inbound_files 行删了；没被忘的附件留着', async () => {
  const f = forgetFixture();
  const kept = saveInbox(f.dataDir, '跑步.txt', Buffer.from('plain'));
  const gone = saveInbox(f.dataDir, '合同.png', PNG);
  const byBytes = saveInbox(f.dataDir, 'notes.txt', Buffer.from('里面写着外贸两个字'));
  recordFiles(f.ledger, f.other.event_id, [kept], f.other.recorded_at);
  recordFiles(f.ledger, f.source.event_id, [gone], f.source.recorded_at);
  recordFiles(f.ledger, f.other.event_id, [byBytes], f.other.recorded_at);
  const { proposal } = await f.propose();
  expect(proposal.scope.files.map(x => x.file).sort()).toEqual([byBytes, gone].sort());
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(existsSync(gone)).toBe(false);
  expect(existsSync(byBytes)).toBe(false);
  expect(existsSync(kept)).toBe(true);
  expect((f.ledger.db.prepare('SELECT path FROM inbound_files').all() as { path: string }[]).map(r => r.path)).toEqual([kept]);
});
