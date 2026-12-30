import { expect, it } from 'vitest';
import { taskTools } from '../../src/agent/tools/tasks.ts';
import { insertBot } from '../../src/bots/store.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { testWorkers } from '../helpers.ts';
import { forAll } from './kit.ts';

type Seed = { status: 'open' | 'running' | 'waiting_user' | 'ended'; live: boolean; here: boolean; bot: boolean };

it('任意票面下不点名补一句：只有一个候选就给它，没有说没有任务，多个只列没结束的任务名', async () => {
  const f = yuanFixture();
  const tickets = new Tickets(f.ledger);
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  const bot = insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  let run = 0; const seen = { one: 0, none: 0, many: 0, liveWins: 0, endedIgnored: 0 };
  await forAll((d) => d.list((x): Seed => ({ status: x.pick(['open', 'running', 'waiting_user', 'ended', 'ended']), live: x.bool(), here: x.pick([true, true, true, false]), bot: x.pick([false, false, false, true]) }), 0, 5), async (seeds) => {
    const thread = `thr-${++run}`;
    const made = seeds.map((s, i) => {
      const t = tickets.dispatch(`seed:${run}:${i}`, { title: `活${run}-${i}`, goal: '做', repo: f.dataDir, worker: 'fake', threadId: s.here ? thread : `${thread}-other`, nodeId: 'mac', completion: [] });
      if (s.status !== 'open') tickets.setState(t.id, 'running', null);
      if (s.status !== 'running' && s.status !== 'open') tickets.setState(t.id, s.status, s.status === 'ended' ? 'done' : null);
      f.ledger.db.prepare('UPDATE assignments SET status=?, ended_at=? WHERE ticket_id=?').run(s.live && s.status !== 'ended' ? 'running' : 'completed', s.live && s.status !== 'ended' ? null : new Date().toISOString(), t.id);
      if (s.bot) f.ledger.db.prepare('UPDATE tickets SET bot_id=? WHERE id=?').run(bot.id, t.id);
      return { ...s, id: t.id, title: t.title };
    });
    const open = made.filter((t) => t.here && !t.bot && t.status !== 'ended');
    const live = open.filter((t) => t.live);
    const want = live.length ? live : open;
    const tool = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId: `steer:${run}`, threadId: thread, wake: () => {}, updated: () => {} })
      .find((t) => t.name === 'steer_task');
    const before = f.ledger.db.prepare('SELECT COUNT(*) FROM steers').pluck().get() as number;
    const got = (await tool?.execute('s', { text: '改一下' }))?.details as { ticket_id?: string; code?: string; text?: string; candidates?: { id: string; title: string }[] };
    const added = (f.ledger.db.prepare('SELECT COUNT(*) FROM steers').pluck().get() as number) - before;
    if (want.length === 1) {
      expect(got.ticket_id).toBe(want[0]?.id); expect(added).toBe(1); seen.one++;
      if (open.length > 1) seen.liveWins++;
    } else if (!want.length) { expect(got).toEqual({ code: 'no_task', text: '没有进行中的任务' }); expect(added).toBe(0); seen.none++; }
    else {
      expect(got.code).toBe('ambiguous'); expect(added).toBe(0);
      expect(got.candidates).toEqual(want.map(({ id, title }) => ({ id, title })));
      for (const t of made.filter((x) => x.status === 'ended')) expect(got.text).not.toContain(t.title);
      seen.many++;
    }
    if (made.some((t) => t.status === 'ended')) seen.endedIgnored++;
  }, { runs: 90 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});
