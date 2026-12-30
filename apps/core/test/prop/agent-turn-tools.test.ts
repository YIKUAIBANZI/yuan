import { expect, it } from 'vitest';
import type { BrainTurnInput } from '../../src/agent/brain/types.ts';
import { enqueueBot } from '../../src/bots/assign.ts';
import { insertBot } from '../../src/bots/store.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { testWorkers, waitFor } from '../helpers.ts';
import { forAll } from './kit.ts';

type Op = 'chat' | 'schedule' | 'report' | 'bot' | 'data';
it('任意来源交替的轮：同一段会话手里的工具名一直一样，没有主人的话时派工由拦截挡下', async () => {
  const seen = { report: 0, scheduled: 0, data: 0, mixed: 0, inBot: 0 };
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  await forAll((d) => d.list((x) => ({ op: x.pick<Op>(['chat', 'schedule', 'schedule', 'schedule', 'report', 'bot', 'data']), inBot: x.pick([false, false, true]) }), 2, 7), async (ops) => {
    const codex = new ScriptedBrain('codex', () => '好');
    const f = yuanFixture({ brains: { codex }, ackJudge: null, voiceModel: null, workers });
    f.yuan.chain.setChain(['codex']);
    const bot = insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
    const tickets = new Tickets(f.ledger);
    let n = 0;
    for (const { op, inBot } of ops) {
      const id = ++n;
      if (inBot) acceptInput(f, op === 'schedule' ? { source: 'schedule', scheduleName: '对账', text: '到点了', conv: bot.conv } : { source: 'chat', via: 'web', text: `话${id}`, conv: bot.conv });
      else if (op === 'chat') f.say(`话${id}`);
      else if (op === 'schedule') f.tick('晨报', '到点了');
      else if (op === 'report') {
        const t = tickets.dispatch(`seed:${id}`, { title: `活${id}`, goal: '做', repo: f.dataDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
        tickets.setState(t.id, 'running', null); tickets.setState(t.id, 'ended', 'done');
        f.yuan.report(Date.now() + 3_600_000);
      } else {
        // 专岗交回的话、工人数据：元那头没有主人的话。
        f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,created_at) VALUES (?,?,'thr-main',?,?)")
          .run(`${op}:x:${id}`, op === 'bot' ? 'bot' : 'worker', JSON.stringify({ kind: 'result', bot: '记账', title: '对账', text: '对完了' }), new Date().toISOString());
        f.yuan.kick();
      }
      await f.yuan.settled();
    }
    await waitFor(() => codex.inputs.length > 0);
    const sessions = new Map<string, BrainTurnInput[]>();
    for (const i of codex.inputs) sessions.set(i.channel, [...sessions.get(i.channel) ?? [], i]);
    for (const [channel, inputs] of sessions) {
      const names = inputs.map((i) => i.tools.map((t) => t.name).sort());
      for (const list of names) expect(list, channel).toEqual(names[0]);
      const sources = new Set<string>();
      for (const i of inputs) {
        const source = f.ledger.db.prepare('SELECT source FROM turns WHERE id=?').pluck().get(i.turnId) as string;
        sources.add(source);
        if (!channel.startsWith('conv-')) {
          expect(i.blockTool('dispatch_task') === undefined, source).toBe(source === 'chat' || source === 'schedule');
          if (i.turnId.startsWith('turn-report:')) seen.report++;
          if (source === 'schedule') seen.scheduled++;
          if (source === 'data') seen.data++;
        } else seen.inBot++;
      }
      if (sources.size > 1) seen.mixed++;
    }
    await f.yuan.close();
  }, { runs: 11 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(2);
});

it('接力里被下一步问一句的那轮和做活那轮是同一段会话，工具清单一样；改东西的在答话那轮由拦截挡下', async () => {
  const codex = new ScriptedBrain('codex', () => '好');
  const f = yuanFixture({ brains: { codex }, ackJudge: null, voiceModel: null });
  f.yuan.chain.setChain(['codex']);
  const bot = insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  const id = enqueueBot(f.ledger, { bot, thread: 'thr-main', turn: 't', src: [], via: 'web', op: 'o', title: '账', goal: '对账', deliverable: '清单', acceptance: ['全'] });
  f.yuan.kick(); await f.yuan.settled();
  f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) VALUES ('ask:next','assign',?,?,?,?)")
    .run(`thr-${bot.conv}`, id, JSON.stringify({ kind: 'ask', ticket_id: id, asker: 'next', from: '出纳', to: '记账', title: '账', text: '哪个月' }), new Date().toISOString());
  f.yuan.kick(); await f.yuan.settled();
  const work = codex.inputs.filter((i) => i.channel.endsWith(`-work-${id}`));
  expect(work.map((i) => i.turnId)).toEqual([`turn-assign:${id}`, 'turn-ask:next']);
  expect(work[1]?.tools.map((t) => t.name).sort()).toEqual(work[0]?.tools.map((t) => t.name).sort());
  for (const name of ['bash', 'write_file', 'send_file']) expect([work[0]?.blockTool(name), work[1]?.blockTool(name)]).toEqual([undefined, expect.stringContaining('只是答下一步')]);
  for (const name of ['read_file', 'web_search', 'ask_yuan']) expect(work[1]?.blockTool(name)).toBeUndefined();
});
