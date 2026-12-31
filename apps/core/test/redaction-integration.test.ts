import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { recordRedactions } from '../src/ledger/redactions.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { boardClient, testConfig } from './helpers.ts';
import { slashed } from '../src/platform/paths.ts';

it('HTTP 含假 sk 消息：archive、DB/WAL、所有模型请求和 logs 零原串；审计1行且正常回复', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-redaction-http-'));
  const fake = startInProcessFakeLLM(); fake.plan.push({ text: '已收到，继续处理。' });
  const config = testConfig(dataDir, fake.baseUrl); const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone,
    onRedact: (id, source, hits) => recordRedactions(ledger, id, source, hits) });
  const hub = new StreamHub();
  const router = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: 'fake' }, emit: e => hub.publish(e) });
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub, port: () => 8765 });
  const secret = 'sk-fake_HTTP_Test_01234567890123456789';
  try {
    const client = await boardClient(dataDir, 8765, (url, init) => app.request(url, init));
    const response = await client('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `帮我检查 ${secret}` }) });
    expect(response.status).toBe(202); await router.settled();
    const history = await (await client('/api/messages')).json() as { messages: { text: string }[]; status: string };
    expect(history.status).toBe('idle'); expect(history.messages.at(-1)?.text).toBe('已收到，继续处理。');
    expect(ledger.db.prepare('SELECT * FROM redactions').all()).toEqual([expect.objectContaining({ source: 'user_message', kind: 'sk', length: secret.length })]);
    expect(fake.requests).toHaveLength(1);
    for (const req of fake.requests) expect(req.body).not.toContain(secret);
    ledger.db.pragma('wal_checkpoint(FULL)');
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()
      && (slashed(e.parentPath).includes('/archive') || slashed(e.parentPath).includes('/logs') || e.name.startsWith('ledger.db')));
    expect(files.some(e => slashed(e.parentPath).includes('/logs'))).toBe(true);
    expect(files.some(e => e.name === 'ledger.db-wal')).toBe(true);
    for (const file of files) expect(readFileSync(join(file.parentPath, file.name)).includes(Buffer.from(secret))).toBe(false);
  } finally { await router.close(); hub.close(); ledger.close(); await fake.close(); }
});

it('Writer 所有事件 text 脱敏并回调事件 id/source，审计仅存哈希', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-redaction-events-')); const ledger = new Ledger(dataDir);
  const calls: string[] = [];
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', onRedact: (id, source, hits) => {
    calls.push(source); recordRedactions(ledger, id, source, hits);
  } });
  const secret = 'sk-fake_ALL_Events_01234567890123456789';
  try {
    const u = writer.user(secret); writer.assistant(secret, 't', [u.event_id]); writer.toolSummary(secret, 't', 'o'); writer.taskEvent(secret, 'evt-worker-test', 'tkt-fake');
    writer.memoryChange({ actor: 'yuan', text: secret, file: 'profile.md', item_ids: [], commit: 'a'.repeat(40), src_event_ids: [] });
    expect(calls).toEqual(['user_message', 'assistant_message', 'tool_summary', 'task_event', 'memory_change']);
    const rows = ledger.db.prepare('SELECT * FROM redactions').all(); expect(rows).toHaveLength(5); expect(JSON.stringify(rows)).not.toContain(secret);
  } finally { ledger.close(); }
});
