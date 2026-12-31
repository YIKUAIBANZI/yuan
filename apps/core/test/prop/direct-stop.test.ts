import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PERMISSION_POLICY, POLICY_ACTIONS, type WorkerAdapter } from '@yuan/shared';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import { insertConv, convThread } from '../../src/conversations/store.ts';
import { DirectAgents, type DirectDeps } from '../../src/direct/run.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { present, testConfig, waitFor } from '../helpers.ts';
import { rig } from './workers2-rig.ts';

let dir: string; let ledger: Ledger; let writer: MemoryWriter; let permits: BrainPermits;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-prop-direct-'));
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', dir);
  testConfig(dir, 'http://127.0.0.1:9');
  ledger = new Ledger(dir); permits = new BrainPermits(ledger, { timeoutMs: 60_000 });
  writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const ask = { brain: 'kimi', channel: 'web' as const, turnId: 't', tool: 'Bash', detail: 'touch a' };
const policy = { ...DEFAULT_PERMISSION_POLICY, preset: 'custom' as const, rules: Object.fromEntries(POLICY_ACTIONS.map((a) => [a, 'ask'])) as typeof DEFAULT_PERMISSION_POLICY.rules };

function direct(adapter: WorkerAdapter) {
  const conv = insertConv(ledger.db, { kind: 'agent', parent: null, agent: 'kimi', cwd: dir, at: new Date().toISOString() }).id;
  const event = writer.user('跑一下', convThread(conv), 'web', conv);
  ledger.recordUser(event);
  const config = testConfig(dir, 'http://127.0.0.1:9');
  const agents = new DirectAgents({ ledger, writer, config, dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, identity: { name: 'y', email: 'y@example.com' },
    emit: () => undefined, adapter, memory: (() => ({ dataDir: dir, config })) as unknown as DirectDeps['memory'], fill: () => undefined, down: () => undefined,
    approve: permits.approve, policy: () => policy });
  return { agents, conv };
}

it('停着的信号不会留下等批的卡', async () => {
  const stopped = new AbortController(); stopped.abort();
  void permits.approve(ask, stopped.signal);
  const left = permits.pending();
  for (const p of left) permits.decide(p.id, 'reject', 'test');
  expect(left).toEqual([]);
});

it('直连轮被停之后名下没有等批的卡', async () => {
  const adapter = { start: async (input: { onPermission: (r: unknown, initialized: boolean) => Promise<unknown> }) => {
    let cancel = () => {};
    const result = new Promise<{ stopReason: string }>((resolve) => { cancel = () => resolve({ stopReason: 'cancelled' }); });
    void input.onPermission({ toolCall: { name: 'Bash', kind: 'execute', rawInput: { command: 'touch a' } } }, true);
    return { result, cancel: async () => { cancel(); }, kill: async () => { cancel(); } };
  } } as unknown as WorkerAdapter;
  const { agents, conv } = direct(adapter);
  agents.kick(conv);
  await waitFor(() => permits.pending().length === 1, 3000);
  await agents.stop(conv);
  const left = permits.pending();
  for (const p of left) permits.decide(p.id, 'reject', 'test');
  expect(left).toEqual([]);
});

it('直连轮停、收起、关机、做完、做砸，卡都收走，停的途中再要的也不出卡；在跑时批了照样放行', async () => {
  for (const how of ['stop', 'reap', 'close', 'done', 'error'] as const) {
    let finish = () => {}; let crash = () => {}; let want!: () => Promise<unknown>; let late: Promise<unknown> | undefined;
    const adapter = { start: async (input: { onPermission: (r: unknown, initialized: boolean) => Promise<unknown> }) => {
      const result = new Promise<{ stopReason: string; lastMessage: string }>((resolve, reject) => { finish = () => resolve({ stopReason: 'end_turn', lastMessage: '好了' }); crash = () => reject(new Error('断了')); });
      want = () => input.onPermission({ toolCall: { name: 'Bash', kind: 'execute', rawInput: { command: 'touch a' } } }, true);
      const end = async () => { late = want(); finish(); };
      return { result, cancel: end, kill: end };
    } } as unknown as WorkerAdapter;
    const { agents, conv } = direct(adapter);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    agents.kick(conv);
    await waitFor(() => want !== undefined, 3000);
    const allowed = want();
    await waitFor(() => permits.pending().length === 1, 3000);
    permits.decide(present(permits.pending()[0]).id, 'approve', 'test');
    expect(await allowed, how).toMatchObject({ allow: true });
    const waiting = want();
    await waitFor(() => permits.pending().length === 1, 3000);
    if (how === 'done') finish(); else if (how === 'error') crash(); else if (how === 'close') await agents.close(); else await agents[how](conv);
    await waitFor(() => permits.pending().length === 0, 3000);
    expect(await waiting, how).toMatchObject({ allow: false });
    if (late) expect(await late, how).toMatchObject({ allow: false });
    await agents.close();
    expect(permits.pending(), how).toEqual([]);
  }
});

it('工人那一轮做完、做砸、被停掉，等批的卡跟着收走；还在跑时批了照样放行', async () => {
  for (const how of ['end', 'fail', 'cancel'] as const) {
    const r = rig(); const cards = new BrainPermits(r.ledger, { timeoutMs: 60_000 });
    const options = (r.runner as unknown as { run: { options: Record<string, unknown> } }).run.options;
    options.approve = cards.approve; options.policy = () => policy;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = r.dispatch(how); await r.run('start_assignment', t.id);
    const round = present(r.rounds.at(-1));
    const want = () => round.input.onPermission({ toolCall: { toolCallId: 't', name: 'Bash', kind: 'execute', rawInput: { command: 'rm report.txt' } } }, true);
    const allowed = want();
    await waitFor(() => cards.pending().length === 1, 3000);
    cards.decide(present(cards.pending()[0]).id, 'approve', 'test');
    expect(await allowed, how).toMatchObject({ allow: true });
    const waiting = want();
    await waitFor(() => cards.pending().length === 1, 3000);
    if (how === 'fail') round.fail(new Error('断了')); else round.end(how === 'cancel' ? { stopReason: 'cancelled', lastMessage: '' } : {});
    await r.settled(t.id);
    await waitFor(() => cards.pending().length === 0, 3000);
    expect(await waiting, how).toMatchObject({ allow: false, cancelled: true });
    expect(await want(), how).toMatchObject({ allow: false });
    expect(cards.pending(), how).toEqual([]);
    r.ledger.close();
  }
});

it('直连轮抛错之后不等主人开口就不再重试', async () => {
  // 票的临时目录建不出来。
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', join(dir, 'missing', 'root'));
  const { agents, conv } = direct({ start: async () => { throw new Error('到不了'); } } as unknown as WorkerAdapter);
  let turns = 0; let timerRan = false;
  vi.spyOn(console, 'error').mockImplementation(() => { if (++turns === 50) void agents.close(); });
  setTimeout(() => { timerRan = true; }, 0);
  agents.kick(conv);
  await waitFor(() => timerRan, 3000);
  expect(agents.failure(conv)).toContain('没接上');
  expect(ledger.pendingIn(conv)).toEqual([]);
  await agents.close();
  expect(turns).toBeLessThanOrEqual(1);
});

it('直连轮连账本都写不进、收不了尾：只记一次错，主人再说一句才重来', async () => {
  const { agents, conv } = direct({ start: async () => ({ result: Promise.resolve({ stopReason: 'end_turn', lastMessage: '' }), cancel: async () => {}, kill: async () => {} }) } as unknown as WorkerAdapter);
  let turns = 0; let timerRan = false;
  vi.spyOn(console, 'error').mockImplementation(() => { if (++turns === 50) void agents.close(); });
  const broken = vi.spyOn(ledger.db, 'transaction').mockImplementation(() => { throw new Error('写不进'); });
  setTimeout(() => { timerRan = true; }, 0);
  agents.kick(conv);
  await waitFor(() => timerRan, 3000);
  expect(turns).toBe(1);
  expect(agents.failure(conv)).toContain('写不进');
  broken.mockRestore();
  ledger.recordUser(writer.user('再来', convThread(conv), 'web', conv));
  agents.kick(conv);
  await waitFor(() => ledger.pendingIn(conv).length === 0, 3000);
  await agents.close();
});
