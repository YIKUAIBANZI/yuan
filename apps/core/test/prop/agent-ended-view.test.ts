import { expect, it } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { assemble, type ContextTask, type ViewInput } from '../../src/agent/view.ts';
import { forAll, type Draw } from './kit.ts';

const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
type Act = { kind: 'ask' | 'reply' | 'event' | 'report'; ticket: number };
const OUTCOMES = { done: '已完成', failed: '失败', cancelled: '已确认停止' } as const;

it('任意派单、回话、进展交错：结束的票在它最后一条进展的位置留着结束标记，排在元更早说的话后面', async () => {
  const seen = { afterStillRunning: 0, endedPending: 0, endedHistory: 0, several: 0 };
  await forAll((d: Draw) => ({
    acts: d.list((x): Act => ({ kind: x.pick(['ask', 'reply', 'event', 'event', 'report']), ticket: x.int(0, 2) }), 2, 14),
    outcomes: [0, 1, 2].map(() => d.pick([null, 'done', 'done', 'failed', 'cancelled'] as const)),
    pendLast: d.bool(),
  }), ({ acts, outcomes, pendLast }) => {
    const events: ArchiveEvent[] = []; const open: string[] = [];
    for (const { kind, ticket } of acts) {
      const n = events.length + 1;
      const base = { event_id: `evt-${n}`, device_id: 'mac', device_seq: n, thread_id: 'thr-main', parent_event_id: null, occurred_at: at(n), recorded_at: at(n) };
      if (kind === 'ask') { events.push({ ...base, type: 'user_message', actor: 'banz', text: `话${n}` }); open.push(base.event_id); }
      else if (kind === 'reply') events.push({ ...base, type: 'assistant_message', actor: 'yuan', turn_id: `turn-${n}`, inbound_ids: open.splice(0), text: `还在跑${n}` });
      // 确定性合报：会被任务行替代掉，不能算作结束标记。
      else if (kind === 'report') events.push({ ...base, type: 'assistant_message', actor: 'yuan', turn_id: `turn-${n}`, inbound_ids: [`report:${n}`], text: `合报${n}` });
      else events.push({ ...base, type: 'task_event', actor: 'worker', ticket_id: `tkt-${ticket}`, text: JSON.stringify({ report_managed: true, ticket_id: `tkt-${ticket}`, status: 'completed', worker_claim: { text: `进展${n}` } }) });
    }
    const tasks: ContextTask[] = outcomes.map((outcome, i) => ({ id: `tkt-${i}`, title: `活${i}`, status: outcome ? 'ended' : 'running', outcome, created_at: at(0), updated_at: at(0), has_live_assignment: outcome ? 0 : 1 }));
    const last = events.at(-1);
    const pendingIds = pendLast && last && last.type !== 'assistant_message' ? [last.event_id] : [];
    const input: ViewInput = { stable: '元', memory: { index: '', profile: '', preferences: '', taste: '' }, summary: null, events, pendingIds, tasks, scene: '', waits: null, now: Date.parse(at(60)) };
    const view = assemble(input);
    const shown = [...view.history, ...view.pending];
    let ended = 0;
    for (const [i, outcome] of outcomes.entries()) {
      const mine = events.filter((e) => e.type === 'task_event' && e.ticket_id === `tkt-${i}`);
      const final = mine.at(-1);
      if (!outcome || !final) continue;
      ended++;
      const left = shown.filter((e) => e.type === 'task_event' && e.ticket_id === `tkt-${i}`);
      expect(left.map((e) => e.event_id), `tkt-${i}`).toEqual([final.event_id]);
      expect(left[0]?.text).toContain(OUTCOMES[outcome]);
      const where = shown.findIndex((e) => e.event_id === final.event_id);
      // 元在它结束前说过的话都排在标记前面，近处看到的最后一句不会是「还在跑」。
      for (const said of view.history.filter((e) => e.type === 'assistant_message' && e.device_seq < final.device_seq)) {
        expect(shown.indexOf(said)).toBeLessThan(where);
        seen.afterStillRunning++;
      }
      if (pendingIds.includes(final.event_id)) seen.endedPending++; else seen.endedHistory++;
    }
    if (ended > 1) seen.several++;
  }, { runs: 400 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(20);
});
