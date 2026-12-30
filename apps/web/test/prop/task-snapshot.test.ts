import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, test } from 'vitest';
import type { TaskView } from '@yuan/shared';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { Tickets } from '../../../core/src/ledger/tickets.ts';
import { mergeSnapshot, mergeTask } from '../../src/task-state.ts';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-snap-')));
afterAll(() => ledger.close());
const tickets = new Tickets(ledger);
const PAGE = 2;

type Step = { kind: 'new' | 'end' | 'snapshot'; pick: number };
const step = (d: Draw): Step => ({ kind: d.pick(['new', 'end', 'snapshot'] as const), pick: d.int(0, 5) });

/** 真账本的一页喂给看板的合并；heard 为假的改动是断线时发生的，事件没收到。 */
function play(steps: readonly Step[]) {
  ledger.db.exec('SAVEPOINT run');
  try {
    let client: TaskView[] = []; const open: string[] = []; let n = 0; let ghosts: string[] = [];
    const tell = (id: string) => { client = mergeTask(client, tickets.view(id) as TaskView); };
    for (const s of steps) {
      if (s.kind === 'new') { const id = tickets.dispatch(`op-${n++}`, { title: '事', goal: '事', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id; tickets.setState(id, 'running', null); open.push(id); tell(id); }
      else if (s.kind === 'end' && open.length) { const id = open.splice(s.pick % open.length, 1)[0] as string; tickets.setState(id, 'ended', 'done'); tell(id); }
      else if (s.kind === 'snapshot') {
        client = mergeSnapshot(client, tickets.page({ limit: PAGE }).tasks);
        ghosts = client.filter((t) => t.ticket_status !== 'ended' && !open.includes(t.id)).map((t) => t.id);
        if (ghosts.length) return ghosts;
      }
    }
    return ghosts;
  } finally { ledger.db.exec('ROLLBACK TO run'); ledger.db.exec('RELEASE run'); }
}

it('事件一条不漏时，快照合并后看板上在办的票账本里都还在办', async () => {
  let ended = 0;
  await forAll((d) => d.list(step, 0, 12), (steps) => { ended += steps.filter((s) => s.kind === 'end').length; expect(play(steps)).toEqual([]); }, { runs: 80 });
  expect(ended).toBeGreaterThan(50);
});

/** 默认一页：断线前在跑的那张结束了，之后又结束了 later 张。 */
function missed(later: number): number {
  ledger.db.exec('SAVEPOINT full');
  try {
    let client: TaskView[] = [];
    const dispatch = (i: number) => { const id = tickets.dispatch(`full-${i}`, { title: '事', goal: '事', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id; tickets.setState(id, 'running', null); return id; };
    const first = dispatch(0); client = mergeSnapshot(client, tickets.page().tasks); tickets.setState(first, 'ended', 'done');
    for (let i = 1; i <= later; i++) tickets.setState(dispatch(i), 'ended', 'done');
    client = mergeSnapshot(client, tickets.page().tasks);
    return client.filter((t) => t.ticket_status !== 'ended').length;
  } finally { ledger.db.exec('ROLLBACK TO full'); ledger.db.exec('RELEASE full'); }
}

it('看板默认那一页装得下时，漏掉的结束由快照补回', () => { expect(missed(49)).toBe(0); });
test.fails('断线期间结束再多的票，重连后也没有一张还显示在办', () => { expect(missed(50)).toBe(0); });
