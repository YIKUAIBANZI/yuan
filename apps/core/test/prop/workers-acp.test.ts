// ACP 适配器对续会话、取消和核验失败的处理，用按剧本回话的替身。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { AcpAdapter, WorkerResumeError, WorkerSafetyError } from '../../src/workers/acp-adapter.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';

const agent = fileURLToPath(new URL('./workers-acp-agent.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-acp-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function launch(spec: object, extra: Partial<WorkerStart> = {}) {
  const log = join(dir, `${n++}.jsonl`);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: dir }, command: { command: process.execPath, args: [agent, JSON.stringify(spec), log] } });
  const sessions: string[] = [];
  const start = adapter.start({ cwd: dir, sandbox: {}, env: {}, executable: process.execPath, prompt: 'p', onSpawn: () => {}, onSession: (id: string) => { sessions.push(id); }, onEvent: () => {}, onPermission: () => ({ allow: false, reason: 'x' }), ...extra } as WorkerStart);
  const rows = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id?: number; method?: string; result?: { outcome?: { outcome: string } } });
  return { start, sessions, rows };
}

it('续会话不带 sessionId 就沿用原来的，带了不一样的或新会话没带都拒绝', async () => {
  const cases = [...product(['new', 'resume'] as const, ['missing', 'same', 'other', 'empty', 'number', 'null'] as const)];
  const got = await Promise.all(cases.map(async ([mode, session]) => {
    const run = launch({ session, after: 'stop' }, mode === 'resume' ? { externalId: 'sess-1' } : {});
    const ok = await run.start.then(async (h) => { await h.result; return true; }, () => false);
    return { mode, session, ok, sessions: run.sessions, prompted: run.rows().some((r) => r.method === 'session/prompt') };
  }));
  const checked = everyOne(got, ({ mode, session, ok, sessions, prompted }) => {
    const accept = session === 'same' || (mode === 'resume' && session === 'missing') || (mode === 'new' && session === 'other');
    expect([ok, prompted, sessions]).toEqual([accept, accept, accept ? [session === 'other' ? 'sess-2' : 'sess-1'] : []]);
  });
  expect(checked).toBe(12);
});

it('无论什么时候取消，当时没答复的权限请求都在 session/cancel 之前收到 cancelled', async () => {
  let pendingSeen = 0; let answeredSeen = 0;
  const gen = (d: Draw) => {
    const at = d.list(() => d.pick([0, 0, 5, 20]), 1, 4).sort((a, b) => a - b);
    return { at, hang: at.map(() => d.pick([true, true, false])), after: d.int(1, at.length) };
  };
  await forAll(gen, async ({ at, hang, after }) => {
    const asked: string[] = []; let reached = () => {}; const ready = new Promise<void>((resolve) => { reached = resolve; });
    const run = launch({ permissions: at }, { onPermission: (request) => {
      const id = (request as { toolCall: { toolCallId: string } }).toolCall.toolCallId; asked.push(id);
      if (asked.length === after) reached();
      return hang[Number(id.slice(1))] ? new Promise<never>(() => {}) : { allow: true, reason: 'ok' };
    } });
    const h = await run.start; await ready;
    await new Promise((resolve) => setTimeout(resolve, 2));
    const open = asked.filter((id) => hang[Number(id.slice(1))]);
    await h.cancel(); await h.result;
    const rows = run.rows(); const cancelAt = rows.findIndex((r) => r.method === 'session/cancel');
    expect(cancelAt).toBeGreaterThan(-1);
    for (const id of open) {
      const reply = rows.findIndex((r) => !r.method && r.id === 100 + Number(id.slice(1)));
      expect([id, reply >= 0 && reply < cancelAt, rows[reply]?.result?.outcome?.outcome]).toEqual([id, true, 'cancelled']);
      pendingSeen++;
    }
    answeredSeen += asked.length - open.length;
  }, { runs: 14, seed: 4 });
  expect(pendingSeen).toBeGreaterThan(10);
  expect(answeredSeen).toBeGreaterThan(2);
});

it('工人回绝续会话时，只试一次，报错里带着它给的原因', async () => {
  const WORDS = ['session', ' ', '不在了', ':', 'No conversation found', '(', '"', '/tmp/x', '中文', '-'] as const;
  let withData = 0;
  await forAll((d) => ({ message: `M${d.text(WORDS, 6)}`, detail: d.bool() ? `D${d.text(WORDS, 6)}` : null, field: d.pick(['message', 'details']), code: d.pick([-32603, -32602, -32002]) }), async ({ message, detail, field, code }) => {
    const run = launch({ refuse: { code, message, ...(detail !== null && { data: { [field]: detail } }) } }, { externalId: 'sess-1' });
    const error = await run.start.then(() => null, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(WorkerResumeError);
    expect(error?.message).toContain(message.trim());
    if (detail !== null) { expect(error?.message).toContain(detail.trim()); withData++; }
    expect(run.rows().filter((r) => r.method === 'session/resume')).toHaveLength(1);
    expect(run.rows().filter((r) => r.method === 'session/new' || r.method === 'session/prompt')).toEqual([]);
  }, { runs: 14, seed: 6 });
  expect(withData).toBeGreaterThan(3);
});

it('核验不过以后，不管断连、退出、报错还是照常结束先到，都按核验失败收尾', async () => {
  const cases = [...product(['hangup', 'exit', 'error', 'stop', null] as const, [0, 30])];
  const got = await Promise.all(cases.map(async ([after, delay]) => {
    const run = launch({ badInit: true, ...(after && { after, delay }) });
    const error = await run.start.then((h) => h.result).then(() => null, (e: unknown) => e);
    return { after, delay, error };
  }));
  expect(everyOne(got, ({ error }) => expect(error).toBeInstanceOf(WorkerSafetyError))).toBe(10);
});
