// 子 agent 的会话历史：清临时目录、补话、写到一半被杀、启动时清理，之后都还接得上。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { AcpAdapter, YUAN_AGENT } from '../../src/workers/acp-adapter.ts';
import { agentSessionDir, agentSessionFile, pruneAgentSessions } from '../../src/workers/agent-sessions.ts';
import type { KeyedApiModel } from '../../src/agent/brain/api-models.ts';
import { startFakeLLM } from '../fakes/fake-llm.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll, type Draw } from './kit.ts';

const crash = fileURLToPath(new URL('./workers-sessions-crash.mjs', import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-ss-'))); dirs.push(d); return d; };

type Op = { kind: 'talk' | 'clear' } | { kind: 'crash'; at: number };
// 每条序列里都夹着清临时目录和写到一半被杀，先后和次数随机。
const sequence = (d: Draw): Op[] => {
  const ops: Op[] = [{ kind: 'clear' }, { kind: 'crash', at: d.int(1, 3) }];
  if (d.bool()) ops.reverse();
  ops.splice(d.int(0, 2), 0, { kind: 'talk' });
  return [...ops, { kind: 'talk' }];
};

it('任意清临时目录、补话、写到一半被杀的先后里，历史都读得出，接得上之前做完的话', async () => {
  const cases: Op[][] = [];
  await forAll(sequence, (ops) => { cases.push(ops); }, { runs: 3, seed: 8 });
  const seen = { crashed: 0, resumedAfterClear: 0, resumedAfterCrash: 0 };
  await Promise.all(cases.map(async (ops) => {
    const d = temp(); const tmp = join(d, 'tmp'); mkdirSync(tmp);
    const llm = await startFakeLLM();
    const model: KeyedApiModel = { id: 'api-a', label: 'fake', apiKey: 'k', spec: { provider: 'api-a', api: 'openai-completions', baseUrl: `${llm.baseUrl}/v1`, model: 'fake-model' } };
    const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel: async () => model, startupTimeoutMs: 20_000,
      command: { command: process.execPath, args: ['--no-warnings', '--import', crash, YUAN_AGENT] } });
    let session: string | undefined; const done: string[] = []; let cleared = false; let crashed = false; let turn = 0;
    const talk = async (crashAt = 0) => {
      const said = `第${turn++}轮要记住`; llm.plan.length = 0; llm.plan.push({ text: `答${said}` });
      const h = await adapter.start({ adapter: 'yuan-agent', env: { TMPDIR: tmp, HOME: d, CRASH_AT: String(crashAt) }, cwd: d, executable: 'bundled', prompt: said, ...(session && { externalId: session }),
        onSpawn: () => {}, onSession: (id: string) => { session = id; }, onEvent: () => {}, onPermission: () => ({ allow: true, reason: 't' }) } as WorkerStart);
      await h.result;
      const sent = llm.requests.at(-1)?.body ?? '';
      for (const earlier of done) expect(sent).toContain(earlier);
      done.push(said);
    };
    try {
      await talk();
      for (const op of ops) {
        if (op.kind === 'clear') { rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp); cleared = true; continue; }
        if (op.kind === 'crash') { await talk(op.at).then(() => {}, () => { seen.crashed++; crashed = true; }); }
        else { await talk(); if (cleared) seen.resumedAfterClear++; if (crashed) seen.resumedAfterCrash++; }
        expect(() => JSON.parse(readFileSync(agentSessionFile(d, session as string), 'utf8')) as unknown).not.toThrow();
      }
    } finally { await llm.close(); }
  }));
  expect(seen.crashed).toBe(3);
  expect(seen.resumedAfterClear).toBeGreaterThan(2);
  expect(seen.resumedAfterCrash).toBeGreaterThan(2);
}, 60_000);

it('启动清理只删过了保留期且票没开着的会话', async () => {
  const f = fixture();
  const other = f.tickets.dispatch('dispatch:old', { title: 'old', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const bind = (ticketId: string, id: string) => f.ledger.db.prepare('UPDATE sessions SET external_id=? WHERE id=(SELECT session_id FROM assignments WHERE ticket_id=?)').run(id, ticketId);
  bind(f.ticket.id, 'open'); bind(other.id, 'ended');
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(other.id);
  const seen = { kept: 0, gone: 0 };
  await forAll((d) => ({ files: ['open', 'ended', 'orphan'].map((id) => ({ id, days: d.pick([0, 1, 29.9, 30.1, 31, 400]) })) }), ({ files }) => {
    const d = temp(); mkdirSync(agentSessionDir(d)); const now = Date.now();
    for (const { id, days } of files) { writeFileSync(agentSessionFile(d, id), '[]'); const at = (now - days * 86_400_000) / 1000; utimesSync(agentSessionFile(d, id), at, at); }
    const stay = files.filter(({ id, days }) => days < 30 || id === 'open').map((x) => x.id);
    expect(pruneAgentSessions(f.ledger, d, now)).toBe(files.length - stay.length);
    expect(files.map((x) => x.id).filter((id) => existsSync(agentSessionFile(d, id)))).toEqual(stay);
    seen.kept += stay.length; seen.gone += files.length - stay.length;
  }, { runs: 60 });
  expect(Math.min(seen.kept, seen.gone)).toBeGreaterThan(40);
});
