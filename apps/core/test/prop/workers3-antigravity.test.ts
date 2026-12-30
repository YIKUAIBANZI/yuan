import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { loadAgents } from '../../src/agent/brain/catalog.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { setSetting } from '../../src/settings/store.ts';
import { watchAntigravity } from '../../src/workers/upstream.ts';
import { present, waitFor } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll, type Draw } from './kit.ts';
import { scratch } from './workers3-shim-rig.ts';

// 步骤类型 17 是报错行；放弃那行的字随错误和版本变，所以这里什么字都给。
const TEXTS = ['API error (attempt 2): request failed (code 502)', 'There was a network issue connecting to the server', 'Agent execution terminated due to error.', 'Agent execution error: x', '以后版本换的新说法', ''];
const steps = (g: Draw, min: number) => g.list(() => ({ type: g.pick([17, 17, 15, 14]), text: g.pick(TEXTS) }), min, 6);
const PLACES = ['antigravity-cli', 'antigravity-cli', 'antigravity-acp', 'nowhere'] as const;
function store(home: string, place: (typeof PLACES)[number], session: string) {
  rmSync(join(home, '.gemini'), { recursive: true, force: true });
  if (place === 'nowhere') return undefined;
  const dir = join(home, '.gemini', place, 'conversations'); mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, `${session}.db`));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  return db;
}

it('会话库停在报错行上就认放弃，断过又接上的不认；库找不到时留一条错误', async () => {
  const home = scratch(); const seen = { gaveUp: 0, recovered: 0, lost: 0 };
  await forAll((g) => ({ place: g.pick(PLACES), before: steps(g, 0), after: steps(g, 1) }), ({ place, before, after }) => {
    const db = store(home, place, 's');
    const add = (list: typeof before) => { for (const s of list) db?.prepare('INSERT INTO steps(step_type,step_payload) VALUES(?,?)').run(s.type, Buffer.from(s.text)); };
    const errors: unknown[] = [];
    add(before);
    const watch = watchAntigravity(home, 's', () => {}, 1_000_000, (e) => { errors.push(e); });
    add(after);
    const got = watch.gaveUp(); watch.stop(); db?.close();
    const ended = after.at(-1)?.type === 17;
    if (place === 'antigravity-cli') {
      expect([got, errors.length]).toEqual([ended, 0]);
      if (ended) seen.gaveUp++; else if (after.some((s) => s.type === 17)) seen.recovered++;
    } else { expect([got, errors.length]).toEqual([false, 1]); seen.lost++; }
  }, { runs: 200, seed: 1 });
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(20);
});

it('会话库以报错收尾的回合，不管工人最后怎么说、按什么理由结束，都不记成做完', async () => {
  let scene = '';
  const { AcpAdapter } = await import('../../src/workers/acp-adapter.ts');
  const { fileURLToPath } = await import('node:url');
  let log = ''; let home = '';
  const f = fixture('normal', (input) => new AcpAdapter({ env: { PATH: process.env.PATH, HOME: home }, command: { command: process.execPath, args: [fileURLToPath(new URL('../fake-acp-agent.ts', import.meta.url)), scene, log] } }).start(input));
  home = f.d; log = f.log;
  f.workers.sandbox = false;
  f.workers.workers.agy = { adapter: 'acp', agent: 'antigravity-acp', executable: 'agy', model: null };
  setSetting(f.ledger, 'brain.agents', [{ id: 'antigravity-acp', label: 'Antigravity', command: 'agy', args: [] }]); loadAgents(f.ledger.db);
  const seen = { failed: 0, done: 0 }; let n = 0;
  await forAll((g) => ({ rows: steps(g, 1), said: g.pick(['好了', '⚠ There was a network issue connecting to the server', 'Agent execution error: boom']) }), async ({ rows, said }) => {
    scene = `message:${said}`;
    const db = present(store(home, 'antigravity-cli', 'fake-session'));
    for (const s of rows) db.prepare('INSERT INTO steps(step_type,step_payload) VALUES(?,?)').run(s.type, Buffer.from(s.text));
    db.close();
    const t = new Tickets(f.ledger).dispatch(`agy${n++}`, { title: 'a', goal: 'g', repo: f.repo, worker: 'agy', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    const e = present(f.effects().find((x) => x.kind === 'start_assignment' && x.status === 'pending' && x.payload.includes(t.id)));
    await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    const first = present(f.tickets.latest(t.id)).id;
    await waitFor(() => f.runner.settling(first) === null);
    const done = rows.at(-1)?.type !== 17;
    expect(f.tickets.assignment(first).status === 'completed').toBe(done);
    if (!done) expect(f.tickets.get(t.id)?.status).not.toBe('ended');
    seen[done ? 'done' : 'failed']++;
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE status='pending'").run();
  }, { runs: 12, seed: 4 });
  expect(seen.failed).toBeGreaterThan(3);
  expect(seen.done).toBeGreaterThan(3);
});
