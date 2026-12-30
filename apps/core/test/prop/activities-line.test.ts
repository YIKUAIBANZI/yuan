import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { listActivities } from '../../src/activities/view.ts';
import { writeActivity } from '../../src/activities/write.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { forAll } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-activities-'));
const ledger = new Ledger(dir);
const db = ledger.db;
db.pragma('synchronous = OFF');
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 0, 0, n)).toISOString();
type Round = { source: string; status: string; said: string; steps: [string, string][]; file: boolean };
/** 一轮连同它的来话、步骤、文件照账本的样子落下。 */
function add(i: number, r: Round, root = i) {
  db.prepare('INSERT INTO turns(id,via,source,status,started_at,ended_at) VALUES (?,?,?,?,?,?)').run(`t${i}`, 'web', r.source, r.status, at(i * 2), at(i * 2 + 1));
  db.prepare('INSERT INTO inbound(id,source,body,created_at,turn_id) VALUES (?,?,?,?,?)').run(`u${i}`, r.source, r.source === 'chat' ? r.said : JSON.stringify({ text: r.said }), at(i * 2), `t${i}`);
  for (const [n, [tool, status]] of r.steps.entries()) db.prepare('INSERT INTO agent_steps(id,turn_id,seq,tool,verb,title,status,detail,started_at) VALUES (?,?,?,?,?,?,?,?,?)').run(`s${i}-${n}`, `t${i}`, n, tool, '跑', 'echo', status, '', at(i * 2));
  if (r.file) db.prepare('INSERT INTO agent_files(id,turn_id,path,name,size,created_at) VALUES (?,?,?,?,1,?)').run(`f${i}`, `t${i}`, `/x/${i}`, `稿${i}.md`, at(i * 2));
  db.prepare('INSERT INTO activities(turn_id,root_id) VALUES (?,?)').run(`t${i}`, `t${root}`);
}
async function rolledBack(run: () => Promise<void>) {
  db.exec('SAVEPOINT p');
  try { await run(); } finally { db.exec('ROLLBACK TO p'); db.exec('RELEASE p'); }
}

it('不管接着说几句、并成几件，每件恰一行标题，从不拿主人原话当标题', async () => {
  let merged = 0; let untitled = 0; let rows = 0;
  await forAll((d) => d.list(() => ({ lines: d.int(1, 3), step: d.bool(), file: d.bool(), titled: d.pick([true, true, false]), same: d.pick([null, 1, 1, 2, 3, 9]) }), 1, 7), (script) => rolledBack(async () => {
    // 独立记一份：每件由哪几轮组成、叫什么；新近的排前面。
    let things: { rounds: number[]; title: string | null }[] = [];
    for (const [i, s] of script.entries()) {
      add(i, { source: 'chat', status: 'replied', said: Array.from({ length: s.lines }, (_, n) => `主人原话${i}-${n}帮我弄一下`).join('\n'), steps: s.step || !s.file ? [['bash', 'done']] : [], file: s.file });
      const recent = things.filter((t) => t.title !== null).slice(0, 5);
      const title = s.titled ? `做了第${i}件` : null;
      await writeActivity(ledger, `t${i}`, '好', async () => JSON.stringify({ same: s.same, title, result: null }));
      const into = title === null || s.same === null ? undefined : recent[s.same - 1];
      if (into) { things = things.filter((t) => t !== into); things.unshift({ rounds: [...into.rounds, i], title }); merged++; }
      else things.unshift({ rounds: [i], title });
      const items = listActivities(ledger, 'main').items;
      expect(items.map((x) => x.id)).toEqual(things.map((t) => `t${t.rounds[0]}`));
      for (const [n, item] of items.entries()) {
        const want = things[n]?.title ?? null;
        expect(item.title).not.toContain('\n');
        expect(item.title).not.toContain('主人原话');
        expect(item.title.length).toBeGreaterThan(0);
        if (want === null) untitled++; else expect(item.title).toBe(want);
        rows++;
      }
    }
  }), { runs: 150 });
  expect(merged).toBeGreaterThan(50);
  expect(untitled).toBeGreaterThan(100);
  expect(rows).toBeGreaterThan(500);
});

it('一件事走到哪，由最后一次实际动手或结束事件定', async () => {
  const seen = new Map<string, number>(); let redone = 0;
  await forAll((d) => ({
    ticket: d.pick([null, null, null, 'done', 'failed', 'failed', 'cancelled', 'cancelled']),
    later: d.list(() => ({ source: d.pick(['chat', 'chat', 'chat', 'report', 'data']), status: d.pick(['replied', 'replied', 'replied', 'replied', 'silent', 'silent', 'failed', 'stopped', 'interrupted']),
      said: '接着', steps: d.pick<[string, string][]>([[], [['bash', 'done']], [['bash', 'failed']], [['cancel_task', 'done']]]), file: d.pick([false, false, true]) }), 0, 4),
  }), ({ ticket, later }) => rolledBack(async () => {
    const rounds: Round[] = [{ source: 'chat', status: 'replied', said: '派一件', steps: [['dispatch_task', 'done']], file: false }, ...later];
    for (const [i, r] of rounds.entries()) add(i, r, 0);
    if (ticket) db.prepare("INSERT INTO tickets(id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('k','票','做','ended',?,?,?,?)").run(ticket, JSON.stringify({ src_event_ids: ['u0'] }), at(0), at(0));
    const last = rounds.at(-1)?.status;
    const acted = later.filter((r) => r.source === 'chat' && r.status === 'replied' && (r.file || r.steps.some(([tool, status]) => tool !== 'cancel_task' && status === 'done')));
    let want: string;
    if (last === 'failed' || last === 'interrupted') want = 'failed';
    else if (last === 'stopped') want = 'stopped';
    else if (ticket === 'done') want = 'done';
    else if (ticket && acted.length) { want = acted.some((r) => r.file) ? 'done' : 'replied'; redone++; }
    else if (ticket) want = ticket === 'failed' ? 'failed' : 'stopped';
    else if (rounds.some((r) => r.file)) want = 'done';
    else want = last === 'silent' ? 'silent' : 'replied';
    const items = listActivities(ledger, 'main').items;
    expect(items).toHaveLength(1);
    expect(items[0]?.state).toBe(want);
    seen.set(want, (seen.get(want) ?? 0) + 1);
  }), { runs: 800 });
  expect([...seen.keys()].sort()).toEqual(['done', 'failed', 'replied', 'silent', 'stopped']);
  for (const n of seen.values()) expect(n).toBeGreaterThan(5);
  expect(redone).toBeGreaterThan(40);
});
