import { expect, it } from 'vitest';
import { insertBot } from '../src/bots/store.ts';
import { settleTicket } from '../src/bots/assign.ts';
import { fixture } from './m3-fixture.ts';
import { planned } from './plan-step.ts';
import { filesFor } from '../src/agent/turns.ts';
import { steerViewsFor, requestSteer } from '../src/ledger/steers.ts';
import { recordReport, stageReports } from '../src/ledger/reports.ts';
import { resolve, join } from 'node:path';

const addFile = (f: ReturnType<typeof fixture>, id: string, turnId: string | null, ticketId: string | null, name: string) =>
  f.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, turnId, ticketId, `/tmp/${name}`, name, 1, new Date().toISOString());

it('汇报轮下不挂任务交的文件（文件在任务详情里）；本轮自己的文件照给', () => {
  const f = fixture();
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  recordReport(f.ledger, `ticket:${f.ticket.id}:asg-1:ended:done`, f.ticket.id, 'done');
  stageReports(f.ledger, Date.now());
  const report = (f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").get() as { id: string }).id;
  addFile(f, 'f1', null, f.ticket.id, 'a.md'); addFile(f, 'f2', null, f.ticket.id, 'b.md');
  addFile(f, 'f3', null, 'other-ticket', 'c.md'); addFile(f, 'f4', 'turn-x', f.ticket.id, 'd.md');
  const out = filesFor(f.ledger, [`turn-${report}`, 'turn-x', 'turn-plain']);
  expect(out[`turn-${report}`]).toBeUndefined();
  expect(out['turn-x']?.map(x => x.name)).toEqual(['d.md']);
  expect(out['turn-plain']).toBeUndefined();
});

it('进展汇报不带文件', () => {
  const f = fixture();
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
  planned(f, f.ticket.id, ['甲'], { at: Date.now() - 20 * 60_000 });
  stageReports(f.ledger, Date.now());
  const { id: report, body } = f.ledger.db.prepare("SELECT id,body FROM inbound WHERE source='report'").get() as { id: string; body: string };
  expect(body).toContain('刚做完「甲」');
  addFile(f, 'f1', null, f.ticket.id, 'a.md');
  expect(filesFor(f.ledger, [`turn-${report}`])).toEqual({});
});

it('补充的视图带 created_at', () => {
  const f = fixture();
  const s = requestSteer(f.ledger, { ticketId: f.ticket.id, text: '再加一条', source: 'card', op: 'steer:t1' });
  expect(steerViewsFor(f.ledger, [f.ticket.id]).get(f.ticket.id)).toEqual([expect.objectContaining({ id: s.id, created_at: s.created_at })]);
  expect(steerViewsFor(f.ledger, [f.ticket.id]).get(f.ticket.id)?.[0]?.created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
});

const completeReport = (f: ReturnType<typeof fixture>, facts?: object) => {
  recordReport(f.ledger, `ticket:${f.ticket.id}:asg-1:ended:done`, f.ticket.id, 'done');
  if (facts) f.ledger.db.prepare("INSERT INTO inbound (id,source,ticket_id,body,created_at) VALUES ('worker-delivery','worker',?,?,'x')")
    .run(f.ticket.id, JSON.stringify({ assignment_id: 'asg-1', outcome: 'done', ...facts }));
  stageReports(f.ledger, Date.now());
  return `turn-${(f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").get() as { id: string }).id}`;
};

it('主聊天汇报只有票和文字：交了关键文件也不挂文件，文件仍在任务里', () => {
  const f = fixture();
  addFile(f, 'report', null, f.ticket.id, '调研.md'); addFile(f, 'page', null, f.ticket.id, '成品.html');
  const turn = completeReport(f, { deliverables: ['/tmp/成品.html'] });
  expect(filesFor(f.ledger, [turn])).toEqual({});
  expect(f.ledger.db.prepare('SELECT COUNT(*) n FROM agent_files WHERE ticket_id=?').get(f.ticket.id)).toEqual({ n: 2 });
});

// Windows 上 /tmp/x 不是绝对路径的原样写法，按本机的拼。
const at = (name: string) => join(resolve('/tmp'), name);

it.each([{ deliverables: undefined }, { deliverables: [at('成品.html')] }, { deliverables: [] }])('bot 转交工人交活同样筛关键文件：$deliverables', ({ deliverables }) => {
  const f = fixture(); const db = f.ledger.db;
  const bot = insertBot(db, { name: '调研', role: '调研', skills: [], at: 'x' });
  db.prepare("UPDATE tickets SET bot_id=?,status='running',mandate=? WHERE id=?").run(bot.id, JSON.stringify({ bot: true, acceptance: [] }), f.ticket.id);
  db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('child','子任务','g','ended','done',?,'x','x')").run(JSON.stringify({ for_ticket: f.ticket.id }));
  const artifacts = ['调研.md', '成品.html', 'source/main.ts', 'assets/a.png'].map(name => ({ path: at(name), name }));
  db.prepare("INSERT INTO inbound (id,source,ticket_id,body,created_at) VALUES ('child-worker','worker','child',?,'x')")
    .run(JSON.stringify({ outcome: 'done', task_dir: resolve('/tmp'), artifacts, deliverables }));
  expect(settleTicket(f.ledger, f.ticket.id, { kind: 'result', text: '交活了', files: [] })).toBe(true);
  const row = db.prepare("SELECT body FROM inbound WHERE source='bot'").get() as { body: string };
  expect(JSON.parse(row.body).files).toEqual(deliverables ?? [at('调研.md')]);
});
