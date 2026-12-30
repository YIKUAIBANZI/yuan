// 经 runner 拼出来、真正交给工人的那份话。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { fixture } from '../m3-fixture.ts';
import { waitFor } from '../helpers.ts';

function rig(scene: string) {
  const starts: WorkerStart[] = [];
  const f = fixture(scene, (input, adapter) => { starts.push(input); return adapter.start(input); });
  return { f, starts };
}
const firstHere = (prompt: string) => prompt.split('\n').find((l) => l.startsWith('你的工作目录是')) ?? '';

it('仓库单的任务书写的目录和分支，就是实际起进程的那个', async () => {
  const { f, starts } = rig('normal');
  await f.execute('start_assignment'); await waitFor(() => starts.length === 1);
  const session = f.tickets.session(f.latest().session_id);
  const line = firstHere(starts[0]?.prompt ?? '');
  expect(line).toContain(`工作目录是 ${starts[0]?.cwd}，`);
  expect(line).toContain(`本单分支 ${session.branch}，`);
});

it('核实没过续跑时，提示里带着最近 20 条被拒动作和理由', async () => {
  const { f, starts } = rig('normal');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('[\"new_commit\"]')) WHERE id=?").run(f.ticket.id);
  const insert = f.ledger.db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status,decided_at) VALUES (?,?,'worker_permission',?,'denied',?)");
  const details = Array.from({ length: 27 }, (_, i) => [
    JSON.stringify({ request: { toolCall: { name: 'Bash', rawInput: { command: `cmd-${i} && ls` } } }, reason: `理由-${i}` }),
    JSON.stringify({ request: { toolCall: { name: 'Write', rawInput: { file_path: `/out/cmd-${i}` } } }, reason: `理由-${i}` }),
    JSON.stringify({ tool: 'notes.send', text: `cmd-${i}`, reason: `理由-${i}` }),
  ][i % 3] as string);
  details.forEach((d, i) => insert.run(`apr-prop-${i}`, f.ticket.id, d, new Date().toISOString()));
  await f.execute('start_assignment');
  await waitFor(() => f.effects().some((e) => e.kind === 'resume' && e.status === 'pending'));
  await f.execute('resume'); await waitFor(() => starts.length === 2);
  const prompt = starts[1]?.prompt ?? '';
  const present = details.map((_, i) => i).filter((i) => new RegExp(`cmd-${i}(?!\\d)`).test(prompt) && new RegExp(`理由-${i}(?!\\d)`).test(prompt));
  expect(present).toEqual(Array.from({ length: 20 }, (_, k) => k + 7));
  expect(prompt).toContain('notes.send');
});

it('没仓库的任务书第一行写的也是实际起进程的目录', async () => {
  const { f, starts } = rig('normal');
  const taskDir = join(f.d, 'tasks/稿'); mkdirSync(taskDir, { recursive: true });
  f.tickets.dispatch('dispatch:plain', { title: '写个稿', goal: 'g', taskDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  await f.execute('start_assignment'); await f.execute('start_assignment');
  await waitFor(() => starts.length === 2);
  const input = starts.find((s) => !s.prompt.includes('本单分支'));
  expect(input?.cwd).toBeTruthy();
  expect(firstHere(input?.prompt ?? '')).toContain(`工作目录是 ${input?.cwd}，`);
});
