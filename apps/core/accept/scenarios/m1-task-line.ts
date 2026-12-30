// M1 任务线验收：H5 没仓库的任务交产物，H6 有仓库的任务 v0 一条线照旧。
// M1 还没有渠道，看板来话的 via 是 web，产物文件不走渠道；非 web 的路由由单测管，M2 接上假平台后补。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ResultCardResponse, TasksResponse, TaskView } from '@yuan/shared';
import { dispatch, g, ok, startYuan, step, until, type Scenario, type Yuan } from '../harness.ts';

const query = <T>(dir: string, sql: string, ...args: unknown[]): T[] => {
  const db = new Database(join(dir, 'ledger.db'), { readonly: true });
  const rows = db.prepare(sql).all(...args) as T[]; db.close();
  return rows;
};
const ended = (y: Yuan, id: string) => until('任务结束', async () => {
  const t = (await y.get<TasksResponse>('/api/tasks')).tasks.find((x) => x.id === id);
  return t?.ticket_status === 'ended' ? t : undefined;
}, 60_000);
const accept = async (y: Yuan, task: TaskView) => {
  const n = await y.post('/api/privileged/nonces', { card_kind: 'accepted', card_id: task.id }); ok(n.ok, `取确认令牌 → ${n.status}`);
  const { nonce } = await n.json() as { nonce: string };
  const r = await y.post(`/api/privileged/tasks/${task.id}/accepted`, { nonce, confirm_method: 'session_nonce' }); ok(r.status === 200, `验收 → ${r.status}`);
  const after = (await y.get<TasksResponse>('/api/tasks')).tasks.find((t) => t.id === task.id);
  ok(after?.accepted_at, '验收后 accepted_at 还是空的');
};
type Sandbox = { network: { allowedDomains: string[]; strictAllowlist: boolean }; filesystem: { allowWrite: string[] } };

const H5: Scenario = { id: 'H5', async run(ctx) {
  const y = await startYuan(ctx, { scene: 'plain-doc' });
  const task = await dispatch(y, { title: '插话机制调研', goal: '调研插话机制，写成文档' });
  const dir = join(y.dir, 'workspace/tasks/插话机制调研');
  const done = await ended(y, task.id);
  await step('产物在任务目录', () => {
    const file = join(dir, '插话机制调研.md');
    ok(existsSync(file) && readFileSync(file, 'utf8').startsWith('# 插话机制调研'), '任务目录里没有那份文档');
  });
  await step('工人在任务目录里做', () => {
    const session = readFileSync(y.workerLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; cwd?: string; sandbox?: Sandbox }).find((r) => r.kind === 'session');
    ok(session?.cwd === dir, `工人 cwd 是 ${String(session?.cwd)}`);
    const write = session.sandbox?.filesystem.allowWrite ?? [];
    ok(write.length === 2 && write[0] === dir && /\/yuan-[^/]+$/.test(write[1] ?? ''), `可写范围是 ${JSON.stringify(write)}`);
    const net = session.sandbox?.network;
    ok(net?.strictAllowlist === false && net.allowedDomains.length === 0, `网络设置是 ${JSON.stringify(net)}`);
  });
  await step('第二级完成', () => {
    ok(done.outcome === 'done' && done.accepted_at === null, `结局是 ${String(done.outcome)}，accepted_at ${String(done.accepted_at)}`);
    const mandate = JSON.parse(query<{ mandate: string }>(y.dir, 'SELECT mandate FROM tickets WHERE id=?', task.id)[0]?.mandate ?? '{}') as { repo?: unknown; task_dir?: string };
    ok(mandate.repo === null && mandate.task_dir === dir, `mandate 是 ${JSON.stringify(mandate)}`);
    ok(done.branch === null, `没仓库的任务有分支：${String(done.branch)}`);
  });
  await step('结果卡', async () => {
    const card = await y.get<ResultCardResponse>(`/api/ui/tasks/${task.id}/result`);
    ok(card.did.length === 0 && card.not.length === 0, `did/not 不空：${JSON.stringify([card.did, card.not])}`);
    ok(card.summary === '交了 1 个文件', `summary 是 ${card.summary}`);
    const p = card.plain; ok(p, '结果卡没有 plain');
    ok(p.artifacts.length === 1 && p.artifacts[0]?.name === '插话机制调研.md' && p.artifacts[0].path === join(dir, '插话机制调研.md') && p.artifacts[0].size > 200, `产物是 ${JSON.stringify(p.artifacts)}`);
    ok(p.worker === 'Claude Code', `工人是 ${p.worker}`);
    ok(p.worker_said?.includes('没有跑真实对比实验'), `工人说的是 ${String(p.worker_said)}`);
    ok(p.started_at !== null && p.ended_at !== null && (p.elapsed_ms ?? -1) >= 0, `用时 ${JSON.stringify([p.started_at, p.ended_at, p.elapsed_ms])}`);
  });
  await step('看板来话不发文件', async () => {
    await until('汇报那轮收完', () => query<{ n: number }>(y.dir, "SELECT COUNT(*) n FROM inbound WHERE source='report' AND processed=1")[0]?.n, 60_000);
    const origin = query<{ origin_via: string }>(y.dir, 'SELECT origin_via FROM tickets WHERE id=?', task.id)[0]?.origin_via;
    ok(origin === 'web', `origin_via 是 ${String(origin)}`);
    const files = query<{ op_id: string }>(y.dir, "SELECT op_id FROM effects WHERE op_id LIKE 'files:%'");
    ok(files.length === 0, `出了文件 effect：${JSON.stringify(files)}`);
  });
  await step('第三级：Banz 验收', () => accept(y, done));
} };

const H6: Scenario = { id: 'H6', async run(ctx) {
  const y = await startYuan(ctx, { scene: 'commit' });
  const before = g(y.repo, ['rev-parse', 'main']);
  const task = await dispatch(y, { title: 'accept repo line', goal: '改一下 work.txt 并提交', repo: y.repo, completion: ['new_commit', 'clean_tree'] });
  // 开工前先翻一遍主人的旧话，分支要等翻完才有。
  await until('有仓库的任务有分支', async () => (await y.get<TasksResponse>('/api/tasks')).tasks.find((t) => t.id === task.id)?.branch);
  const done = await ended(y, task.id);
  await step('派工到 worktree', () => {
    const mandate = JSON.parse(query<{ mandate: string }>(y.dir, 'SELECT mandate FROM tickets WHERE id=?', task.id)[0]?.mandate ?? '{}') as { repo?: unknown; task_dir?: unknown; completion?: unknown };
    ok(typeof mandate.repo === 'string' && mandate.task_dir === undefined, `mandate 是 ${JSON.stringify(mandate)}`);
    ok(JSON.stringify(mandate.completion) === JSON.stringify(['new_commit', 'clean_tree']), `完成标准是 ${JSON.stringify(mandate.completion)}`);
    ok(g(y.repo, ['rev-parse', 'main']) === before, 'main 被动了');
    ok(g(y.repo, ['log', '-1', '--format=%s', String(done.branch)]) === 'fake work', '分支上没有工人的提交');
  });
  await step('核实通过、待你确认', () => {
    ok(done.outcome === 'done' && done.accepted_at === null, `结局是 ${String(done.outcome)}，accepted_at ${String(done.accepted_at)}`);
    const facts = query<{ body: string }>(y.dir, "SELECT body FROM inbound WHERE source='worker' AND ticket_id=? AND json_extract(body,'$.outcome')='done'", task.id);
    const f = JSON.parse(facts.at(-1)?.body ?? '{}') as { verification?: { criterion: string; status: string }[]; artifacts?: unknown };
    ok(f.artifacts === undefined, '有仓库的事实行里出现了 artifacts');
    ok(JSON.stringify(f.verification?.map((v) => [v.criterion, v.status])) === JSON.stringify([['new_commit', 'pass'], ['clean_tree', 'pass']]), `核实是 ${JSON.stringify(f.verification)}`);
  });
  await step('结果卡没有 plain', async () => {
    const card = await y.get<ResultCardResponse>(`/api/ui/tasks/${task.id}/result`);
    ok(card.plain === undefined, '有仓库的结果卡出现了 plain');
    ok(card.did.length > 0, `did 是空的：${JSON.stringify(card)}`);
  });
  await step('验收', () => accept(y, done));
} };

export default [H5, H6] satisfies Scenario[];
