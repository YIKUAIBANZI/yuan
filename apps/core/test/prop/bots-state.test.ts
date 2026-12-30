import { join } from 'node:path';
import { expect, it } from 'vitest';
import { enqueueBot, settleRun, settleTicket } from '../../src/bots/assign.ts';
import { Bots, type BotsDeps } from '../../src/bots/service.ts';
import { liveBots, type Bot } from '../../src/bots/store.ts';
import { Conversations, type ConversationsDeps } from '../../src/conversations/service.ts';
import { pendingConvs } from '../../src/conversations/store.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { loadWorkers } from '../../src/workers/registry.ts';
import { yuanFixture } from '../agent-helpers.ts';

function rig(stop: BotsDeps['stop'] = async () => undefined) {
  const f = yuanFixture();
  const bots = new Bots({ ledger: f.ledger, dataDir: f.dataDir, workers: loadWorkers(join(f.dataDir, 'config/workers.yaml')), model: async () => '[]', stop, emit: () => undefined });
  const make = async (name: string) => { const r = await bots.create({ name, role: `${name}岗` }); if ('error' in r) throw new Error(r.error); return liveBots(f.ledger.db).find((b) => b.id === r.id) as Bot; };
  let n = 0;
  const give = (bot: Bot) => enqueueBot(f.ledger, { bot, thread: 'thr-main', turn: 'turn-none', src: [], via: 'web', op: `op-${++n}`, title: '活', goal: '活', deliverable: '结果', acceptance: ['对'] });
  const open = () => f.ledger.db.prepare("SELECT id FROM tickets WHERE bot_id IS NOT NULL AND status<>'ended'").all() as { id: string }[];
  return { ...f, bots, make, give, open };
}
const gated = () => { let release = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; }); return { gate, release }; };

it.fails('在等上一步回话的专岗票最后总能等到答案或交回元', async () => {
  const r = rig();
  const up = await r.make('查账'); const down = await r.make('写稿');
  const first = r.give(up); settleTicket(r.ledger, first, { kind: 'result', text: '好', files: [] });
  const second = r.give(down);
  settleRun(r.ledger, second, undefined, { kind: 'question', text: '哪个月', peer: { ticket: first, name: up.name } });
  expect(pendingConvs(r.ledger.db).map((c) => c.id)).toContain(up.conv);
  await r.bots.retire(up.id);
  const t = new Tickets(r.ledger).get(second) as { status: string; mandate: string };
  const stranded = t.status === 'waiting_user' && (JSON.parse(t.mandate) as { peer?: { open: boolean } }).peer?.open === true
    && !pendingConvs(r.ledger.db).some((c) => c.id === up.conv);
  expect(stranded).toBe(false);
});

it.fails('退役了的专岗名下没有没结束的票', async () => {
  const hold = gated();
  const r = rig(() => hold.gate);
  const bot = await r.make('记账');
  const retiring = r.bots.retire(bot.id);
  // 退役还在等那一轮停下，这时另一轮照样能派给它。
  const found = liveBots(r.ledger.db).find((b) => b.id === bot.id);
  if (found) r.give(found);
  hold.release(); await retiring;
  expect(liveBots(r.ledger.db)).toEqual([]);
  expect(r.open()).toEqual([]);
});

it.fails('退役了的专岗下面没有还开着的旁聊', async () => {
  const hold = gated();
  const r = rig(() => hold.gate);
  const bot = await r.make('记账');
  const convs = new Conversations({ ledger: r.ledger, writer: r.writer, config: r.config, dataDir: r.dataDir, yuan: r.yuan, bots: r.bots, emit: () => undefined } as unknown as ConversationsDeps);
  const retiring = r.bots.retire(bot.id);
  convs.openSide(bot.conv, '另聊', '另一件事');
  hold.release(); await retiring;
  expect(r.ledger.db.prepare('SELECT title FROM conversations WHERE parent_id=? AND archived_at IS NULL').all(bot.conv)).toEqual([]);
});

it.fails('同时建两个同名专岗只成一个', async () => {
  const r = rig();
  await Promise.all([r.bots.create({ name: '记账', role: '记账' }), r.bots.create({ name: '记账', role: '记账' })]);
  expect(liveBots(r.ledger.db).map((b) => b.name)).toEqual(['记账']);
});

it.fails('在岗专岗的名字不分大小写也两两不同', async () => {
  const r = rig();
  await r.make('Ops');
  await r.bots.create({ name: 'ops', role: 'ops' });
  expect(new Set(liveBots(r.ledger.db).map((b) => b.name.toLowerCase())).size).toBe(liveBots(r.ledger.db).length);
});
