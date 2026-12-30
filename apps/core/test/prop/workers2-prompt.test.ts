import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { initDataDir } from '../../src/init.ts';
import { composePrompt, promptNotes } from '../../src/workers/run/prompt.ts';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { testWorkers } from '../helpers.ts';
import { everyOne, product } from './kit.ts';

const d = mkdtempSync(join(tmpdir(), 'yuan-prompt-')); initDataDir(d);
const ledger = new Ledger(d); const tickets = new Tickets(ledger);
afterAll(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
const workers = testWorkers({}, { bash_allow: ['git'] });
const run = { options: { ledger, workers } } as unknown as RunnerState;

const REPO = '/repo/main'; const CWD = '/repo/worktrees/t1';
const ADAPTERS = ['claude-agent-acp', 'codex-acp', 'acp', 'yuan-agent'] as const;
const PREV = ['first', 'steer', 'pause', 'crash', 'nudge', 'question'] as const;
let n = 0;
function prompt(o: { adapter: (typeof ADAPTERS)[number]; tier: 'open' | 'sandbox' | 'strict'; plain: boolean; prev: (typeof PREV)[number]; steered: boolean }) {
  const ticket = tickets.dispatch(`p${n++}`, { title: 't', goal: 'goal', repo: REPO, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const first = tickets.latest(ticket.id) as NonNullable<ReturnType<Tickets['latest']>>;
  let id = first.id;
  const resume = o.prev !== 'first';
  if (resume) {
    ledger.db.prepare("UPDATE assignments SET status='completed',cancel_kind=? WHERE id=?").run(o.prev === 'steer' || o.prev === 'pause' ? o.prev : null, id);
    id = `${id}-2`;
    ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'starting')").run(id, ticket.id, first.session_id, 'fake', 'mac');
  }
  if (o.steered) ledger.db.prepare("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES(?,?,'card','换个写法','recorded',?,?,?)").run(`s${n}`, ticket.id, id, new Date().toISOString(), `op${n}`);
  // 核实没过和追问的续跑带一条 nudge 效果，证据在上一轮的事件里。
  const nudge = o.prev === 'nudge' || o.prev === 'question';
  if (nudge) ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,'{}','')").run(first.id, o.prev === 'nudge' ? 'nudge' : 'question_nudge');
  const nudgeEffect = nudge ? { payload: JSON.stringify({ nudgeAssignmentId: first.id, questionNudge: o.prev === 'question' }) } : undefined;
  const notes = promptNotes(run, { grant: null, allow: [], floorAllowed: [], native: undefined, nudgeEffect, extra: [], reads: [], tier: o.tier, plain: o.plain });
  return composePrompt(run, { id, ticket, resume, worker: { adapter: o.adapter, executable: 'x' }, notes, nudgeEffect,
    workspace: { tier: o.tier, cwd: CWD, target: o.plain ? null : { repo: REPO, worktree: { cwd: CWD, branch: 'yuan/t1', baseline: 'b' } }, plain: o.plain ? {} : null } as never }).prompt;
}
const domain = () => product(ADAPTERS, ['open', 'sandbox', 'strict'] as const, [false, true], PREV, [false, true]);

it('续跑提示说「不是拒绝」，当且仅当上一轮是为转交补充或主人暂停而打断的', () => {
  let said = 0;
  const count = everyOne(domain(), ([adapter, tier, plain, prev, steered]) => {
    const has = prompt({ adapter, tier, plain, prev, steered }).includes('不是拒绝，也不是禁止');
    expect(has).toBe((prev === 'steer' && steered) || prev === 'pause');
    if (has) said++;
  });
  expect(count).toBe(4 * 3 * 2 * 6 * 2);
  expect(said).toBe(4 * 3 * 2 * (1 + 2));
});

it('提示让有仓库的工人读的规矩文件都在它自己的目录里', () => {
  let asked = 0;
  everyOne(domain(), ([adapter, tier, plain, prev, steered]) => {
    if (plain) return;
    const text = prompt({ adapter, tier, plain, prev, steered });
    expect(text).not.toContain('仓库根');
    for (const sentence of text.split(/[。；\n]/).filter((s) => /(CLAUDE|AGENTS)\.md/.test(s))) {
      expect(sentence).toContain('当前目录');
      expect(sentence).not.toContain(REPO);
      asked++;
    }
  });
  expect(asked).toBeGreaterThan(90);
});
