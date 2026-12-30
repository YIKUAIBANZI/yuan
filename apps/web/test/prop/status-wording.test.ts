import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, test } from 'vitest';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { isPaused, isPausing, requestPause, settlePaused, switchTarget } from '../../../core/src/ledger/pause.ts';
import { statusText } from '../../../core/src/ledger/reports.ts';
import { Tickets } from '../../../core/src/ledger/tickets.ts';
import { conclusionOf, conclusionText, parseClause, splitEvidence } from '../../src/conclusion.ts';
import { statusOf } from '../../src/ui-state.ts';
import { everyOne, explore, product } from '../../../core/test/prop/kit.ts';

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-word-')));
afterAll(() => ledger.close());
const tickets = new Tickets(ledger);
const must = <T>(v: T | undefined): T => { if (v === undefined) throw new Error('测试前提缺失'); return v; };

function running(op: string) {
  const id = tickets.dispatch(op, { title: '事', goal: '事', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id;
  tickets.setState(id, 'running', null); const a = () => must(tickets.latest(id)).id;
  tickets.transition(a(), 'starting'); tickets.transition(a(), 'running');
  return { id, a };
}
type Run = ReturnType<typeof running>;
const shapes: Record<string, (r: Run) => void> = {
  在跑: () => {},
  暂停中: ({ id }) => { requestPause(tickets, `p-${id}`, id); },
  已暂停: ({ id, a }) => { requestPause(tickets, `p-${id}`, id); tickets.transition(a(), 'stopped'); settlePaused(tickets, must(tickets.latest(id)), undefined, () => false); },
  停止中: ({ id }) => { tickets.cancel(`c-${id}`, id); },
  受阻: ({ id, a }) => { tickets.transition(a(), 'completed'); tickets.setState(id, 'waiting_user', null); },
  失败: ({ id, a }) => { tickets.transition(a(), 'failed'); tickets.setState(id, 'ended', 'failed'); },
};
/** 两边说同一张票：core 的那句按汇报的算法从账本取，看板的按任务视图推。 */
function both(shape: string) {
  const run = running(`op-${shape}-${Math.random()}`); shapes[shape]?.(run);
  const ticket = must(tickets.get(run.id)); const a = must(tickets.latest(run.id)); const view = must(tickets.view(run.id));
  const core = statusText({ ...ticket, paused: isPaused(ticket, a), pausing: isPausing(a), stopping: a.status === 'stop_requested', unknown: a.status === 'unknown' } as never);
  return { core, board: conclusionText(conclusionOf(view, [])), view };
}
const about = (s: string) => ['暂停', '停止', '受阻'].filter((w) => s.includes(w));

it('暂停中以外的各种状态，看板和汇报归到同一类', () => {
  const rest = Object.keys(shapes).filter((s) => s !== '暂停中');
  expect(everyOne(rest, (shape) => { const got = both(shape); expect(about(got.board)).toEqual(about(got.core)); })).toBe(5);
});

test('主人按了暂停还没停稳时，看板说的是暂停不是停止', () => {
  const got = both('暂停中');
  expect(got.view.pausing).toBe(true); expect(got.core).toBe('正在暂停');
  expect(about(got.board)).toEqual(['暂停']);
});

it('暂停、换工人、继续、停止怎么连着点，对话那行和右栏说的是同一件事', () => {
  const run = running('op-seq'); const { id } = run;
  const latest = () => must(tickets.latest(id));
  let n = 0; const op = () => `seq-${n++}`;
  const seen = new Set<string>();
  const only = (ok: boolean) => { if (!ok) throw new Error('这一步现在点不了'); };
  const word = (s: string) => ['暂停', '停止', '更换'].filter((w) => s.includes(w));
  const got = explore(ledger.db, {
    depth: 5,
    ops: {
      暂停: () => only(tickets.pause(op(), id)),
      换工人: () => only(tickets.pause(op(), id, 'other')),
      停止: () => { only(must(tickets.get(id)).status !== 'ended'); tickets.cancel(op(), id); },
      继续: () => only(tickets.resume(id)),
      工人开工: () => { only(latest().status === 'queued'); tickets.transition(latest().id, 'starting'); tickets.transition(latest().id, 'running'); },
      工人确认停下: () => {
        const a = latest(); only(a.status === 'stop_requested');
        const to = switchTarget(ledger, a); const pause = isPausing(a);
        tickets.transition(a.id, 'stopped');
        if (pause) settlePaused(tickets, latest(), to, () => true); else tickets.setState(id, 'ended', 'cancelled');
      },
    },
    key: () => { const t = must(tickets.get(id)); const a = latest(); return [t.status, t.outcome, a.status, a.cancel_kind, a.worker, switchTarget(ledger, a)].join(' '); },
    invariant: () => {
      const view = must(tickets.view(id));
      const board = conclusionText(conclusionOf(view, [])); const side = statusOf(view, []).text;
      expect(word(board), `对话「${board}」右栏「${side}」`).toEqual(word(side));
      seen.add(board);
    },
  });
  expect(got.states).toBeGreaterThan(8);
  expect([...seen]).toEqual(expect.arrayContaining(['正在暂停', '正在更换工人', '已暂停', '正在停止', '已停止', '执行中']));
});

const bools = [false, true] as const;
/** statusText 每个分支要看的字段全排一遍。 */
function* sentences() {
  for (const [status, outcome] of [['open', null], ['running', null], ['waiting_user', null], ['ended', 'done'], ['ended', 'failed'], ['ended', 'cancelled'], ['ended', null]] as const)
    for (const [hold, waits, plain, extra] of product(['', 'paused', 'pausing', 'stopping', 'unknown'] as const,
      ['', 'quota', 'delegation', 'blocked', 'approval', 'question', 'stuck1', 'stuck2', 'denied'] as const, bools, bools)) {
      yield { status, outcome, plain, ...(hold && { [hold]: true }),
        ...(waits === 'quota' && { worker_quota: { message: '额度用完，三点恢复' } }), ...(waits === 'delegation' && { delegation_pending: true }),
        ...(waits === 'blocked' && { blocked_actions: [{ action: 'push', attempted: true }] }), ...(waits === 'approval' && { approval: 'push' }),
        ...(waits === 'question' && { question_open: true }), ...(waits === 'stuck1' && { stuck: ['测试没过'] }), ...(waits === 'stuck2' && { stuck: ['测试没过', '文件缺了'] }),
        ...(waits === 'denied' && { denied_actions: ['push'] }), ...(extra && { user_denied_actions: ['push'], test_edits: ['a.test.ts'], faults: '链接打不开' }) };
    }
}
const all = () => [...new Set([...sentences()].map((t) => statusText(t as never)))];
const waitsForOwner = (s: string) => s.includes('等你');
const keepsIt = (s: string) => { const got = parseClause(s); return ['blocked', 'approval'].includes(got.conclusion?.kind ?? '') || waitsForOwner(splitEvidence(s).head); };

it('除了停在多条核实上的那句，要主人处理的话都不会收进依据', () => {
  const asking = all().filter((s) => waitsForOwner(s) && !s.startsWith('停在核实'));
  expect(everyOne(asking, (s) => expect(keepsIt(s)).toBe(true))).toBeGreaterThanOrEqual(5);
});

test.fails('要主人处理的话不会收进折叠的依据里', () => {
  everyOne(all().filter(waitsForOwner), (s) => expect(keepsIt(s)).toBe(true));
});

test.fails('汇报能说出的每一句状态看板都认得', () => {
  everyOne(all(), (s) => expect(parseClause(s).conclusion).not.toBeNull());
});
