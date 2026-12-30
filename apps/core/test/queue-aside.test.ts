import { expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { waitFor } from './helpers.ts';

// 汇报、叫醒那一趟卡着时进来的提醒和聊天：收尾后自己接着处理，不用等下一次叫醒。
type Fixture = ReturnType<typeof yuanFixture>;

function report(f: Fixture, kind: 'done' | 'blocked') {
  const t = new Tickets(f.ledger).dispatch('seed', { title: '修登录', goal: '修登录', repo: f.dataDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  f.ledger.db.prepare(kind === 'done' ? "UPDATE tickets SET status='ended',outcome='done' WHERE id=?" : "UPDATE tickets SET status='waiting_user' WHERE id=?").run(t.id);
  recordReport(f.ledger, kind === 'done' ? `ticket:${t.id}:asg-1:ended:done` : 'blocked:1', t.id, kind);
  f.yuan.report(Date.now());
}
const wake = (f: Fixture, conv = 'thr-main') => f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,created_at) VALUES ('plan-1','plan',?,'{}',?)").run(conv, new Date().toISOString());
const done = (f: Fixture, source: string) => f.ledger.db.prepare('SELECT processed FROM inbound WHERE source=?').get(source);

it('主线：大脑正在说汇报时到点的那条，汇报说完就处理', async () => {
  const f = yuanFixture();
  const gate = createGate();
  f.fake.plan.push({ gate, text: '汇报说完了' }, { text: '该吃药了' });
  report(f, 'done');
  await waitFor(() => f.fake.requests.length === 1);
  f.tick('提醒', '吃药');
  gate.release(); await f.yuan.settled();
  expect(done(f, 'schedule')).toEqual({ processed: 1 });
  expect(f.replies().map((r) => r.text)).toEqual(['汇报说完了', '该吃药了']);
});

it('主线：模板汇报还在润色时主人说的话，汇报发出后就回', async () => {
  const gate = createGate();
  let busy = false;
  const f = yuanFixture({ ackJudge: null, voiceModel: async () => { busy = true; await gate.wait; return ''; } });
  f.fake.plan.push({ text: '在' });
  report(f, 'blocked');
  await waitFor(() => busy);
  f.say('在不在');
  gate.release(); await f.yuan.settled();
  expect(done(f, 'chat')).toEqual({ processed: 1 });
  expect(f.replies().at(-1)?.text).toBe('在');
});

it('bot 对话：清单叫醒那一轮卡着时到点的那条，收尾后就处理', async () => {
  const f = yuanFixture();
  const { db } = f.ledger;
  db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES('bot-1','记账','帮主人记账','live','2026-12-04T00:00:00Z')").run();
  db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,bot_id) VALUES('cnv-bot','bot','记账',1,'2026-12-04T00:00:00Z','bot-1')").run();
  const gate = createGate();
  f.fake.plan.push({ gate, text: '清单看过了' }, { text: '该记账了' });
  wake(f, 'thr-cnv-bot');
  f.yuan.report(Date.now());
  await waitFor(() => f.fake.requests.length === 1);
  acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, { source: 'schedule', scheduleName: '提醒', text: '记账', conv: 'cnv-bot' });
  gate.release(); await f.yuan.settled();
  expect(done(f, 'schedule')).toEqual({ processed: 1 });
  expect(f.replies().map((r) => r.text)).toEqual(['清单看过了', '该记账了']);
});

it('补的那一趟又没答成：两批各问一轮就停，不空转', async () => {
  const brain = new ScriptedBrain('claude', () => '');
  brain.mode = 'other';
  const gate = createGate();
  const start = brain.startTurn.bind(brain);
  let held = false;
  brain.startTurn = (input) => {
    const turn = start(input);
    if (held) return turn;
    held = true;
    return { ...turn, done: turn.done.then(async (r) => { await gate.wait; return r; }) };
  };
  const f = yuanFixture({ brains: { claude: brain }, ackJudge: null });
  f.yuan.chain.setChain(['claude']);
  wake(f);
  f.yuan.report(Date.now());
  await waitFor(() => held);
  f.tick('早报', '说早报');
  gate.release(); await f.yuan.settled();
  // 本机 agent 一批试两次。
  expect(brain.inputs).toHaveLength(4);
  for (let i = 0; i < 3; i++) { f.yuan.report(Date.now()); await f.yuan.settled(); }
  expect(brain.inputs).toHaveLength(4);
});

it('close() 之后不再为排着的那条问大脑', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ gate: createGate(), text: '没说完' });
  wake(f);
  f.yuan.report(Date.now());
  await waitFor(() => f.fake.requests.length === 1);
  f.tick('早报', '说早报');
  await f.yuan.close();
  expect(f.fake.requests).toHaveLength(1);
  expect(done(f, 'schedule')).toEqual({ processed: 0 });
});
