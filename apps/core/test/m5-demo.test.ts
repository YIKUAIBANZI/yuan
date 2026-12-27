// M5 演示脚本第 5–6 步（SPEC 9.1，docs/plans/m5-dod.md「收尾」）：临时数据目录 + 假工人，不起真工人。
// 第 5 步：先派 Claude Code、再派 Codex，两张卡并行，结束后两个 worktree 各 1 个新提交。
// 第 6 步：两个假工人跑完；切到"全跑完再报"后，中途不开口，只在全部结束时汇报一次（条数 = 1）。反例：按阶段汇报是两次。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReportMode, WorkerStart } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { stageReports } from '../src/ledger/reports.ts';

const fakeCodex = fileURLToPath(new URL('./fake-codex-agent.ts', import.meta.url));
afterEach(() => vi.unstubAllEnvs());
type F = ReturnType<typeof fixture>;

function setup() {
  const box: { f?: F } = {};
  const f = fixture('commit', (input: WorkerStart, adapter: AcpAdapter) => {
    if (input.adapter !== 'codex-acp') return adapter.start(input);
    const d = present(box.f).d;
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, command: { command: process.execPath, args: [fakeCodex, 'commit', join(d, 'codex.jsonl')] } }).start(input);
  });
  box.f = f;
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  f.workers.workers.codex = { adapter: 'codex-acp', executable: 'bundled' } as never;
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const codex = f.tickets.dispatch('dispatch:m5-demo-codex', { title: 'codex 任务', goal: 'goal', repo: f.repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  return { f, codex };
}
async function start(f: F, ticketId: string) {
  const e = present(f.effects().find(x => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === ticketId));
  const r = await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return r;
}
const ended = (f: F, ticketId: string) => () => f.tickets.get(ticketId)?.status === 'ended';
const reports = (f: F) => (f.ledger.db.prepare('SELECT text FROM report_batches ORDER BY rowid').all() as { text: string }[]).map(r => r.text);
const stage = (f: F) => stageReports(f.ledger, Date.now(), f.config.report);
const newCommits = (f: F, ticketId: string) => {
  const s = f.tickets.session(present(f.tickets.latest(ticketId)).session_id);
  return Number(execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'rev-list', '--count', `${present(s.baseline)}..HEAD`], { cwd: present(s.cwd), encoding: 'utf8' }).trim());
};

it('演示第 5 步：先派 Claude Code 再派 Codex，两张卡同时在跑，结束后两个 worktree 各 1 个新提交', async () => {
  const { f, codex } = setup();
  await start(f, f.ticket.id); await start(f, codex.id);
  // 两张都开过工（各有自己的 assignment、各自的 worktree），不是排队跑完一个才开下一个。
  const cwds = [f.ticket.id, codex.id].map(id => f.tickets.session(present(f.tickets.latest(id)).session_id).cwd);
  expect(new Set(cwds).size).toBe(2);
  await waitFor(() => ended(f, f.ticket.id)() && ended(f, codex.id)(), 15000);
  expect(f.ledger.db.prepare('SELECT worker, status FROM assignments ORDER BY rowid').all()).toEqual([{ worker: 'fake', status: 'completed' }, { worker: 'codex', status: 'completed' }]);
  expect(newCommits(f, f.ticket.id)).toBe(1);
  expect(newCommits(f, codex.id)).toBe(1);
});

it.each([
  ['all_done', 0, 1],
  // 反例：按阶段汇报时，第一个跑完就开口，第二个跑完再开口一次。
  ['phase', 1, 2],
] as const)('演示第 6 步：看板切到 %s 后，第一个跑完时汇报 %d 条，两个都跑完共 %d 条', async (mode: ReportMode, afterFirst, afterBoth) => {
  const { f, codex } = setup();
  await f.auth();
  for (const id of [f.ticket.id, codex.id]) {
    const r = await f.req(`/api/tasks/${id}/report-mode`, { report_mode: mode });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { task: { report_mode: string } }).task.report_mode).toBe(mode);
  }
  await start(f, f.ticket.id);
  await waitFor(ended(f, f.ticket.id), 15000);
  stage(f);
  expect(reports(f)).toHaveLength(afterFirst);
  await start(f, codex.id);
  await waitFor(ended(f, codex.id), 15000);
  stage(f);
  // 之后再收口也不多说一句。
  stage(f);
  const texts = reports(f);
  expect(texts).toHaveLength(afterBoth);
  const last = present(texts.at(-1));
  expect(last).toContain('codex 任务');
  // 全跑完再报：唯一一条把两张卡合成一句；按阶段汇报的第二条只说刚结束的那张。
  if (mode === 'all_done') expect(last.split('\n\n')[0]).toBe('2 个任务：task 已结束，还没核实结果，codex 任务 已结束，还没核实结果。');
  // 汇报进了待处理（元的下一轮说出来），条数和批次一致。
  expect(f.ledger.pending().filter(i => i.source === 'report')).toHaveLength(afterBoth);
});
