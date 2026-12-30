import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { CodexBrain } from '../../src/agent/brain/codex.ts';
import { turnMessage, type SessionRow } from '../../src/agent/brain/cli.ts';
import type { BrainMessage } from '../../src/agent/brain/types.ts';
import { assemble, contextText, type ContextTask } from '../../src/agent/view.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll, type Draw } from './kit.ts';

const memory = { index: '', profile: '', preferences: '', taste: '' };
let seq = 0;
const base = (id: string) => ({ event_id: id, device_seq: ++seq, device_id: 'mac', thread_id: 'thr-main', occurred_at: '2026-01-01T00:00:00Z', recorded_at: '2026-01-01T00:00:00Z' });
const said = (id: string) => ({ ...base(id), type: 'user_message', text: `〔${id}〕`, channel: 'web' }) as unknown as ArchiveEvent;
const answer = (id: string, turn: string, inbound: string[]) => ({ ...base(id), type: 'assistant_message', turn_id: turn, inbound_ids: inbound, text: `〔${id}〕` }) as unknown as ArchiveEvent;
const progress = (id: string, ticket: string) => ({ ...base(id), type: 'task_event', ticket_id: ticket, text: `〔${id}〕` }) as unknown as ArchiveEvent;
const task = (id: string, status: string): ContextTask => ({ id, title: id, status, outcome: status === 'ended' ? 'done' : null, created_at: '', updated_at: '2026-01-01T00:00:00Z', has_live_assignment: 0 }) as ContextTask;

/** 一个 CLI 会话：照账喂它，记下它见过的全部文字。 */
function session() {
  let row: SessionRow | undefined; let heard = '';
  return (events: ArchiveEvent[], pendingIds: string[], tasks: ContextTask[], turn: string) => {
    const view = assemble({ stable: '', memory, summary: null, events, pendingIds, tasks, scene: '', waits: null, now: Date.parse('2026-01-01T00:00:00Z') });
    const message = (e: ArchiveEvent): BrainMessage => ({ id: e.event_id, role: e.type === 'assistant_message' ? 'assistant' : 'user', text: contextText(e), at: 0, seq: e.device_seq,
      ...((e.type === 'assistant_message' || e.type === 'tool_summary') && { turnId: e.turn_id }) });
    const sent = turnMessage({ prompt: { stable: '', memory: '', summary: '', turn: view.turn, system: '' }, history: view.history.map(message), pending: view.pending.map(message) }, row);
    heard += sent.text;
    const unheard = view.history.map((e) => e.event_id).filter((id) => !heard.includes(`〔${id}〕`));
    row = { session_id: 's', seen_id: null, seen_turn: turn, injected: 0, pid: null, stable: sent.stable, memory_hash: sent.memoryHash, input_tokens: 1, seen_seq: sent.seenSeq, turn_blocks: JSON.stringify(sent.blocks) };
    // 它自己这一轮说的话不用补。
    return { unheard, own: (id: string) => { heard += `〔${id}〕`; } };
  };
}

it('任务只往结束走时续聊的会话把每条历史都见过一次', async () => {
  const gen = (d: Draw) => d.list(() => ({
    add: d.list(() => ({ kind: d.pick(['say', 'task', 'report'] as const), ticket: d.pick(['k1', 'k2']) }), 0, 3), end: d.pick([null, null, 'k1', 'k2']),
  }), 2, 5);
  let checked = 0;
  await forAll(gen, (rounds) => {
    const feed = session(); const events: ArchiveEvent[] = []; const status = new Map<string, string>(); let n = 0;
    rounds.forEach((round, i) => {
      for (const a of round.add) {
        const id = `e${n++}`;
        if (a.kind === 'say') events.push(said(id));
        else if (a.kind === 'task') { if (status.get(a.ticket) !== 'ended') { events.push(progress(id, a.ticket)); status.set(a.ticket, 'running'); } }
        else events.push(answer(id, `turn-report:${id}`, [`report:${id}`]));
      }
      if (round.end && status.has(round.end)) status.set(round.end, 'ended');
      const ask = `q${i}`; events.push(said(ask));
      const out = feed(events, [ask], [...status].map(([id, s]) => task(id, s)), `t${i}`);
      expect(out.unheard).toEqual([]);
      events.push(answer(`r${i}`, `t${i}`, [ask])); out.own(`r${i}`);
      if (i > 0) checked++;
    });
  }, { runs: 400 });
  expect(checked).toBeGreaterThan(500);
});

it.fails('任务接着做以后会话没见过的旧进展会补给它', () => {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-view-')));
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('k1','k1','g','ended','done','{}','x','x')").run();
  const status = () => ledger.db.prepare("SELECT status FROM tickets WHERE id='k1'").pluck().get() as string;
  const events = [progress('p1', 'k1'), progress('p2', 'k1'), said('q0')];
  const feed = session();
  const first = feed(events, ['q0'], [task('k1', status())], 't0');
  events.push(answer('r0', 't0', ['q0'])); first.own('r0');
  requestSteer(ledger, { op: 'again', ticketId: 'k1', source: 'card', text: '再补一版', reopen: true });
  expect(status()).toBe('open');
  events.push(said('q1'));
  const out = feed(events, ['q1'], [task('k1', status())], 't1');
  ledger.close();
  expect(out.unheard).toEqual([]);
});

/** 假 codex 把额度提示当正文说完，这一轮照常结束。 */
function quotaCodex(dir: string): string {
  const source = readFileSync(fileURLToPath(new URL('../fakes/fake-codex.mjs', import.meta.url)), 'utf8');
  const said = source.replace("message('a', ['你', '好']);", "message('a', ['Rate limit reached，稍后再试']);");
  if (said === source) throw new Error('假 codex 改了样子');
  writeFileSync(join(dir, 'fake-codex-quota.mjs'), said);
  return join(dir, 'fake-codex-quota.mjs');
}

it.fails('首选那家没答成而别家替它答的话下次续聊会补给它', async () => {
  const claude = new ScriptedBrain('claude', () => '别家替答的暗号');
  const own: { codex?: CodexBrain } = {};
  const f = yuanFixture({ brains: { claude, codex: new Proxy({} as CodexBrain, { get: (_t, k) => { const v = Reflect.get(own.codex as CodexBrain, k) as unknown; return typeof v === 'function' ? (v as () => unknown).bind(own.codex) : v; } }) } });
  const dir = f.dataDir;
  const codex = own.codex = new CodexBrain({ dataDir: dir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: dir }, bin: [process.execPath, quotaCodex(dir)] });
  f.yuan.chain.setPick('codex', { model: 'fake-model', effort: 'low' });
  f.yuan.chain.setChain(['codex', 'claude']);
  f.say('第一句'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: '别家替答的暗号', brain: 'claude' });
  await f.yuan.chain.tick();
  f.say('你刚才答了什么'); await f.yuan.settled();
  await codex.close();
  const fed = readFileSync(join(dir, 'brain', 'codex', 'web', 'fake-log.jsonl'), 'utf8').trim().split('\n')
    .map((l) => (JSON.parse(l) as { stdin?: string }).stdin).flatMap((l) => l?.includes('"turn/start"') ? [l] : []);
  expect(fed).toHaveLength(2);
  expect(fed[1]).toContain('别家替答的暗号');
});
