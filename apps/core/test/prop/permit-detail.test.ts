import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_PERMISSION_POLICY, POLICY_ACTIONS, type WorkerAdapter } from '@yuan/shared';
import { AcpBrain } from '../../src/agent/brain/acp.ts';
import { ClaudeCodeBrain } from '../../src/agent/brain/claude.ts';
import { CodexBrain } from '../../src/agent/brain/codex.ts';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import type { Approver, PermissionAsk } from '../../src/agent/brain/types.ts';
import { bashTool } from '../../src/agent/hands/bash.ts';
import { startMcp } from '../../src/agent/mcp.ts';
import type { ToolEnv } from '../../src/agent/types.ts';
import { convThread, insertConv } from '../../src/conversations/store.ts';
import { DirectAgents, type DirectDeps } from '../../src/direct/run.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { permissionHandler } from '../../src/workers/run/permissions.ts';
import { call, handsEnv } from '../hands-fixture.ts';
import { testConfig, waitFor } from '../helpers.ts';
import { brainRig, FAKE_CLAUDE, FAKE_CODEX } from './brain-rig.ts';
import { forAll } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanups.splice(0).reverse()) await close(); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'yuan-prop-card-')); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const policy = { ...DEFAULT_PERMISSION_POLICY, preset: 'custom' as const, rules: Object.fromEntries(POLICY_ACTIONS.map((a) => [a, 'ask'])) as typeof DEFAULT_PERMISSION_POLICY.rules };
const NOTICE = /\n…（后面还有 (\d+) 字没显示）$/;

function cards() {
  const dir = temp(); testConfig(dir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dir); cleanups.push(() => ledger.close());
  const permits = new BrainPermits(ledger, { timeoutMs: 60_000 });
  const show = (detail: string) => {
    void permits.approve({ brain: 'codex', channel: 'web', turnId: 't', tool: 'Bash', detail }, new AbortController().signal);
    const card = permits.pending().at(-1) as { id: string; detail: string };
    permits.decide(card.id, 'reject', 'test');
    return card.detail;
  };
  return { show };
}

it('卡上要么是原文全文，要么是原文开头加一句还有几个字没显示，两段加起来正好是全文', async () => {
  const { show } = cards(); let whole = 0; let cut = 0;
  await forAll((d) => {
    const unit = d.text(['a', ' ', '中', '\n', '…', '（', '1'], 5) + 'x';
    const size = d.pick([1, 499, 501, 2999, 3000, 3001, 3002, 6000, d.int(1, 9000)]);
    return unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  }, (detail) => {
    const got = show(detail);
    if (detail.length <= 3000) { expect(got).toBe(detail); whole++; return; }
    const notice = NOTICE.exec(got);
    expect(notice, '长文要写明没显示全').not.toBeNull();
    const head = got.slice(0, notice?.index);
    expect(detail.startsWith(head)).toBe(true);
    expect(head.length).toBeGreaterThanOrEqual(2999);
    expect(head.length + Number(notice?.[1])).toBe(detail.length);
    cut++;
  });
  expect(Math.min(whole, cut)).toBeGreaterThan(50);
});

it.fails('现状缺陷：第 3000 个字正好是表情时，卡上被截成半个字', () => {
  const detail = `${'a'.repeat(2999)}😀bbbb`;
  const got = cards().show(detail);
  expect(detail.startsWith(got.replace(NOTICE, ''))).toBe(true);
});

const ACP = `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let rest = ''; let prompt;
process.stdin.setEncoding('utf8').on('data', (c) => { const lines = (rest + c).split('\\n'); rest = lines.pop(); for (const l of lines) {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's' } });
  else if (m.method === 'session/prompt') { prompt = m.id; const command = JSON.stringify(m.params).match(/CMD<(.*?)>/)[1];
    send({ id: 'p', method: 'session/request_permission', params: { sessionId: 's', toolCall: { toolCallId: '1', title: 'Bash', kind: 'execute', rawInput: { command } }, options: [{ optionId: 'n', name: 'no', kind: 'reject_once' }] } }); }
  else if (m.id === 'p') send({ id: prompt, result: { stopReason: 'end_turn' } });
  else if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
} });`;

it('不管哪个入口要批准，递给卡片的命令和参数一个字不少', async () => {
  let asks: PermissionAsk[] = [];
  const approve: Approver = async (ask) => { asks.push(ask); return { allow: false, reason: '不批' }; };
  const entrances: Record<string, (command: string) => Promise<unknown>> = {};

  for (const [name, fake, Brain] of [['claude', FAKE_CLAUDE, ClaudeCodeBrain], ['codex', FAKE_CODEX, CodexBrain]] as const) {
    const rig = brainRig(fake); cleanups.push(rig.dispose);
    const brain = new Brain({ ...rig.options, approve, policy: () => policy }); cleanups.push(() => brain.close());
    entrances[name] = async (command) => (await brain.startTurn(rig.input({ mode: 'permit', command })).done);
  }
  const rig = brainRig(); cleanups.push(rig.dispose);
  writeFileSync(join(rig.dir, 'agent.mjs'), ACP);
  const acp = new AcpBrain({ ...rig.options, approve, policy: () => policy, kind: { id: 'kimi', command: process.execPath, args: [join(rig.dir, 'agent.mjs')], login: 'x' } });
  cleanups.push(() => acp.close());
  entrances.acp = async (command) => (await acp.startTurn(rig.input({}, { pending: [{ id: `a${asks.length}-${command.length}`, role: 'user', text: `CMD<${command}>`, at: 1, seq: 1 }] })).done);

  const hands = handsEnv(); cleanups.push(() => rmSync(hands.dataDir, { recursive: true, force: true }));
  hands.env.approve = approve; hands.env.policy = policy;
  entrances.bash = (command) => call([bashTool(hands.env)], 'bash', { command }).catch(() => {});

  const notes = temp(); mkdirSync(join(notes, 'config'));
  writeFileSync(join(notes, 'config/mcp.yaml'), dump({ servers: { notes: { command: process.execPath, args: [fileURLToPath(new URL('../fakes/fake-notes-mcp.ts', import.meta.url))], env: { FAKE_NOTES_LOG: join(notes, 'n') }, ask: ['create_note'] } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir: notes, env: { PATH: process.env.PATH, HOME: notes }, log: () => {}, approve });
  cleanups.push(() => hub.close());
  const turnEnv = { config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;
  entrances.mcp = (title) => call(hub.tools(turnEnv), 'mcp__notes__create_note', { title });

  const dir = temp(); vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', dir);
  const config = testConfig(dir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dir); cleanups.push(() => ledger.close());
  const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  entrances.direct = async (command) => {
    const conv = insertConv(ledger.db, { kind: 'agent', parent: null, agent: 'kimi', cwd: dir, at: new Date().toISOString() }).id;
    ledger.recordUser(writer.user('跑一下', convThread(conv), 'web', conv));
    const adapter = { start: async (input: { onPermission: (r: unknown, initialized: boolean) => Promise<unknown> }) => ({
      result: input.onPermission({ toolCall: { name: 'Bash', kind: 'execute', rawInput: { command } } }, true).then(() => ({ stopReason: 'end_turn' })), cancel: async () => {}, kill: async () => {} }) } as unknown as WorkerAdapter;
    const agents = new DirectAgents({ ledger, writer, config, dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, identity: { name: 'y', email: 'y@example.com' },
      emit: () => undefined, adapter, memory: (() => ({ dataDir: dir, config })) as unknown as DirectDeps['memory'], fill: () => undefined, down: () => undefined,
      approve, policy: () => policy });
    cleanups.push(() => agents.close());
    const before = asks.length; agents.kick(conv);
    await waitFor(() => asks.length > before, 4000);
  };

  const run = { event: () => {}, update: () => {}, tickets: { assignment: () => ({ status: 'running' }) }, options: { ledger, env: { HOME: dir }, dataDir: dir, approve, policy: () => policy } };
  ledger.db.pragma('foreign_keys = OFF');
  const handle = permissionHandler(run as never, { id: 'a', ticketId: 't', worker: 'kimi', native: undefined, externalTools: false,
    workspace: { floorAllowed: [], tier: 'open', cwd: dir, target: undefined, plain: undefined } as never });
  entrances.worker = (command) => handle({ toolCall: { name: 'Bash', kind: 'execute', rawInput: { command } } } as never, true) as Promise<unknown>;

  // 末尾的记号保证「只剩开头」一定看得出来。
  for (const [name, ask] of Object.entries(entrances)) {
    for (const size of [501, 3500]) {
      const command = `touch ${'长'.repeat(size % 1000)}${' b'.repeat(size / 2 | 0)} tail-${name}`;
      asks = [];
      await ask(command);
      expect(asks.length, name).toBe(1);
      expect(asks[0]?.detail, `${name} ${command.length}`).toContain(command);
    }
  }
  expect(Object.keys(entrances).sort()).toEqual(['acp', 'bash', 'claude', 'codex', 'direct', 'mcp', 'worker']);
});
