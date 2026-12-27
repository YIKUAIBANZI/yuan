// 初识读邮箱：只给只读的那个工具，一次最多 40 次调用。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { startMcp } from '../src/agent/mcp.ts';
import { WorkerTools } from '../src/workers/worker-tools.ts';
import { aiSaid, claudeSession, rig, said } from './intro-fixture.ts';

vi.setConfig({ testTimeout: 60000 });

const FAKE = fileURLToPath(new URL('./intro-fake-gmail-mcp.ts', import.meta.url));
const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

it('选了邮箱：票的工具白名单里只有只读的那个；第 41 次外部调用被挡', async () => {
  const hubDir = mkdtempSync(join(tmpdir(), 'yuan-intro-mail-')); mkdirSync(join(hubDir, 'config'));
  const log = join(hubDir, 'calls.jsonl'); writeFileSync(log, '');
  writeFileSync(join(hubDir, 'config/mcp.yaml'), dump({ servers: { gmail: { command: process.execPath, args: [FAKE], env: { FAKE_GMAIL_LOG: log } } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir: hubDir, env: { PATH: process.env.PATH, HOME: hubDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  expect(hub.servers().find((s) => s.name === 'gmail')?.state).toBe('on');

  const r = rig({ mcp: () => hub });
  cleanups.push(() => r.cleanup());
  claudeSession(r.home, '/work/app', 's1', [said('以后都先写测试'), aiSaid('好')]);
  expect(r.intro.start(['claude', 'mail'])).not.toBeNull();
  await r.waitFor(() => r.run().ticket_id !== null);
  const ticketId = r.run().ticket_id as string;
  const mandate = JSON.parse((r.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(ticketId) as { mandate: string }).mandate) as { tools?: string[] };
  expect(mandate.tools).toEqual(['gmail.search_threads']);
  expect(JSON.parse(r.run().sources)).toMatchObject({ mail: { state: 'given' } });

  const asg = (r.ledger.db.prepare('SELECT id FROM assignments WHERE ticket_id=?').get(ticketId) as { id: string }).id;
  const tools = new WorkerTools({ hub: () => hub, ledger: r.ledger,
    event: (id, kind, payload) => { r.ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(id, kind, JSON.stringify(payload), new Date().toISOString()); }, update: () => undefined });
  const tmp = mkdtempSync('/tmp/yt-');
  const grant = await tools.open({ ticketId, assignmentId: asg, tmp, allow: mandate.tools as string[] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());

  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['gmail__search_threads']);
  expect(textOf(await client.callTool({ name: 'gmail__send_email', arguments: { to: 'a', text: 'b' } }))).toBe('这张票没给这个工具');
  for (let i = 1; i <= 40; i++) expect((await client.callTool({ name: 'gmail__search_threads', arguments: { q: `q${i}` } })).isError, `第 ${i} 次`).toBeFalsy();
  const over = await client.callTool({ name: 'gmail__search_threads', arguments: { q: 'q41' } });
  expect(over.isError).toBe(true);
  expect(textOf(over)).toBe('够了，交吧');
  const made = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string });
  expect(made).toHaveLength(40);
  expect(made.every((c) => c.tool === 'search_threads')).toBe(true);
});
