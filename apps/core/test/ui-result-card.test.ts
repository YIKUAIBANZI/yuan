import { expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResultCardResponse } from '@yuan/shared';
import { git } from '../src/workers/worktree.ts';
import { resultCard } from '../src/ui/result-card.ts';
import { fixture } from './m3-fixture.ts';

// 结果卡（D57）：每行都要能从账本或 git 证明；工人自述不作依据。
const who = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
function setup(f: ReturnType<typeof fixture>, commits: number) {
  const baseline = git(f.repo, ['rev-parse', 'HEAD']);
  const branch = 'yuan/test-branch';
  git(f.repo, ['checkout', '-q', '-b', branch]);
  for (let i = 0; i < commits; i++) { writeFileSync(join(f.repo, `f${i}.txt`), 'a\nb\n'); git(f.repo, ['add', '.']); git(f.repo, [...who, 'commit', '-q', '-m', `第 ${i + 1} 步`]); }
  const a = f.latest();
  f.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=? WHERE id=?').run(f.repo, branch, baseline, a.session_id);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  return { baseline, branch, a };
}
const event = (f: ReturnType<typeof fixture>, kind: string, payload: unknown) =>
  f.ledger.db.prepare('INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,?,?,?)').run(f.latest().id, kind, JSON.stringify(payload), '2026-11-08T00:01:00Z');
const deny = (f: ReturnType<typeof fixture>, id: string, detail: unknown) =>
  f.ledger.db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status,decided_at) VALUES (?,?,'worker_permission',?,'denied','2026-11-08T00:02:00Z')").run(id, f.ticket.id, JSON.stringify(detail));
const facts = (f: ReturnType<typeof fixture>, id: string, body: unknown) =>
  f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,processed,created_at) VALUES (?,'worker','thr-main',?,?,1,'2026-11-08T00:03:00Z')").run(id, f.ticket.id, JSON.stringify(body));
const row = (card: ResultCardResponse | null, id: string) => [...card?.did ?? [], ...card?.not ?? []].find(r => r.id === id);

it('做了：改动和提交来自 git，依据是原始 stat/log；没有远端写"没有推送"；结论由行拼出', () => {
  const f = fixture(); setup(f, 2);
  const card = resultCard(f.ledger, f.ticket.id);
  expect(row(card, 'files')).toMatchObject({ kind: 'did', text: '改了 2 个文件，+4 −0' });
  expect(row(card, 'files')?.evidence).toContain('f0.txt');
  expect(row(card, 'commits')).toMatchObject({ kind: 'did', text: '提交 2 次' });
  expect(row(card, 'commits')?.evidence).toMatch(/第 2 步[\s\S]*第 1 步/);
  expect(row(card, 'push')).toMatchObject({ kind: 'no', text: '没有推送（仓库没有远端）', source: 'git remote' });
  expect(card?.summary).toBe('改了 2 个文件，+4 −0；提交 2 次；没有推送（仓库没有远端）');
  for (const r of [...card?.did ?? [], ...card?.not ?? []]) { expect(r.source).not.toBe(''); expect(r.evidence).not.toBe(''); }
});

it('推送：有远端时按 ls-remote 实查；分支在远端就是"推送了"，不在就是"没有推送"', () => {
  const f = fixture(); const { branch } = setup(f, 1);
  const bare = join(f.d, 'remote.git'); mkdirSync(bare); git(bare, ['init', '-q', '--bare']);
  git(f.repo, ['remote', 'add', 'origin', bare]);
  expect(row(resultCard(f.ledger, f.ticket.id), 'push')).toMatchObject({ kind: 'no', text: '没有推送' });
  git(f.repo, ['push', '-q', 'origin', branch]);
  const pushed = row(resultCard(f.ledger, f.ticket.id), 'push');
  expect(pushed).toMatchObject({ kind: 'did', text: '推送了' });
  expect(pushed?.evidence).toContain(`refs/heads/${branch}`);
});

it('没做：没提交没改文件、任务目录有未提交改动、被拦的动作逐条列出（含你拒绝的推送）', () => {
  const f = fixture(); setup(f, 0);
  writeFileSync(join(f.repo, 'dirty.txt'), 'x');
  deny(f, 'apr-1', { request: { toolCall: { name: 'Write', rawInput: { file_path: '/outside/forbidden' } } }, reason: '写入路径在 worktree 外' });
  deny(f, 'apr-2', { request: { toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } }, action: 'push', reason: 'x' });
  event(f, 'tool_call', { kind: 'edit', rawInput: { file_path: join(f.repo, 'a.txt') } });
  const card = resultCard(f.ledger, f.ticket.id);
  expect(card?.did).toEqual([]);
  expect(row(card, 'files')).toMatchObject({ kind: 'no', text: '没有改文件' });
  expect(row(card, 'commits')).toMatchObject({ kind: 'no', text: '没有提交' });
  expect(row(card, 'uncommitted')).toMatchObject({ kind: 'no', text: '有 1 个文件改了没提交' });
  expect(row(card, 'uncommitted')?.evidence).toContain('dirty.txt');
  const denied = row(card, 'denied');
  expect(denied).toMatchObject({ kind: 'no', text: '2 个动作被拦下' });
  expect(denied?.evidence).toContain('/outside/forbidden · 规则拦下：写入路径在 worktree 外');
  expect(denied?.evidence).toContain('git push origin main · 你拒绝');
  expect(row(card, 'push')?.evidence).toContain('推送请求被你拒绝');
  // 有拦截时不能说"只在任务目录里写过"。
  expect(row(card, 'scope')).toBeUndefined();
});

it('范围那一行的依据：沙盒里跑的写"Bash 在沙盒里"，开关关着跑的（init_verified.sandbox 为 false）不写', () => {
  const f = fixture(); setup(f, 1);
  event(f, 'tool_call', { kind: 'edit', rawInput: { file_path: join(f.repo, 'f0.txt') }, locations: [{ path: join(f.repo, 'f0.txt') }] });
  expect(row(resultCard(f.ledger, f.ticket.id), 'scope')?.evidence).toContain('Bash 在沙盒里');
  event(f, 'init_verified', { agent: 'x', sandbox: true });
  expect(row(resultCard(f.ledger, f.ticket.id), 'scope')?.evidence).toContain('Bash 在沙盒里');
  f.ledger.db.prepare("DELETE FROM worker_events WHERE kind='init_verified'").run();
  event(f, 'init_verified', { agent: 'x', sandbox: false });
  const open = row(resultCard(f.ledger, f.ticket.id), 'scope');
  expect(open?.text).toBe('只在任务目录里写过文件');
  expect(open?.evidence).toContain('1 次写入');
  expect(open?.evidence).not.toContain('沙盒');
});

it('测试：只认 core 核实事实；工人自称通过不算；没核实时看 Mandate 里没跑的原因', () => {
  const f = fixture(); setup(f, 1);
  facts(f, 'in-claim', { worker_claim: '测试全部通过', test_result: 'pass' });
  expect(row(resultCard(f.ledger, f.ticket.id), 'tests')).toBeUndefined();
  facts(f, 'in-1', { report_managed: true, verification: [{ criterion: 'tests_pass', status: 'fail', reason: '2 个用例失败' }], test_output_tail: 'FAIL a.test.ts', worker_claim: '测试全部通过' });
  const fail = row(resultCard(f.ledger, f.ticket.id), 'tests');
  expect(fail).toMatchObject({ kind: 'no', text: '测试没通过' }); expect(fail?.evidence).toContain('FAIL a.test.ts');
  facts(f, 'in-2', { report_managed: true, verification: [{ criterion: 'tests_pass', status: 'pass', reason: 'exit 0' }] });
  expect(row(resultCard(f.ledger, f.ticket.id), 'tests')).toMatchObject({ kind: 'did', text: '测试通过' });
  facts(f, 'in-3', { report_managed: true, verification: [{ criterion: 'tests_pass', status: 'skipped', reason: '仓库没有测试命令' }] });
  expect(row(resultCard(f.ledger, f.ticket.id), 'tests')).toMatchObject({ kind: 'no', text: '测试没跑：仓库没有测试命令' });
  const g = fixture(); setup(g, 1);
  const m = JSON.parse((g.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(g.ticket.id) as { mandate: string }).mandate) as object;
  g.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...m, tests_not_run: 'repo_unconfigured' }), g.ticket.id);
  expect(row(resultCard(g.ledger, g.ticket.id), 'tests')).toMatchObject({ kind: 'no', text: '核实没跑测试（仓库没有测试命令）', source: '账本 · tickets 测试豁免记录' });
  g.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...m, tests_not_run: 'repo_exempt', tests_not_run_reason: '端口（沙盒）不可用' }), g.ticket.id);
  expect(row(resultCard(g.ledger, g.ticket.id), 'tests')).toMatchObject({ kind: 'no', text: '核实没跑测试（仓库豁免：端口（沙盒）不可用）' });
  g.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...m, tests_not_run: 'repo_exempt' }), g.ticket.id);
  expect(row(resultCard(g.ledger, g.ticket.id), 'tests')).toMatchObject({ kind: 'no', text: '核实没跑测试（仓库豁免）' });
}, 20_000);

it('范围与失败：写入全在任务目录才写那一行；越界或 git 读不出时不写，不猜；接口未结束 409', async () => {
  const f = fixture(); setup(f, 1);
  event(f, 'tool_call', { kind: 'edit', rawInput: { file_path: join(f.repo, 'f0.txt') }, locations: [{ path: join(f.repo, 'f0.txt') }] });
  event(f, 'tool_call', { kind: 'read', rawInput: { file_path: '/etc/hosts' } });
  expect(row(resultCard(f.ledger, f.ticket.id), 'scope')).toMatchObject({ kind: 'did', text: '只在任务目录里写过文件' });
  expect(row(resultCard(f.ledger, f.ticket.id), 'scope')?.evidence).toContain('1 次写入');
  event(f, 'tool_call', { kind: 'edit', rawInput: { file_path: join(f.d, 'elsewhere.txt') } });
  expect(row(resultCard(f.ledger, f.ticket.id), 'scope')).toBeUndefined();
  // git 全部失败：只剩账本能证明的行。
  const blind = resultCard(f.ledger, f.ticket.id, () => null);
  expect([...blind?.did ?? [], ...blind?.not ?? []].map(r => r.id)).toEqual([]);
  expect(blind?.summary).toBe('');
  expect(resultCard(f.ledger, 'tkt-none')).toBeNull();
  await f.auth();
  expect((await f.req(`/api/ui/tasks/${f.ticket.id}/result`)).status).toBe(200);
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
  expect((await f.req(`/api/ui/tasks/${f.ticket.id}/result`)).status).toBe(409);
  expect((await f.req('/api/ui/tasks/tkt-none/result')).status).toBe(404);
}, 20_000);

it('工人自述不进卡：消息里说"已推送、测试全过"，卡里仍按 git 和账本写没推送、没测试行；结论只由行拼出', () => {
  const f = fixture(); setup(f, 1);
  event(f, 'message_chunk', { content: { type: 'text', text: '已推送到 origin，测试全部通过' } });
  const card = resultCard(f.ledger, f.ticket.id);
  expect(row(card, 'push')).toMatchObject({ kind: 'no', text: '没有推送（仓库没有远端）' });
  expect(row(card, 'tests')).toBeUndefined();
  const all = [...card?.did ?? [], ...card?.not ?? []];
  for (const r of all) { expect(r.text).not.toContain('测试全部通过'); expect(r.evidence).not.toContain('已推送到 origin'); }
  expect(card?.summary).toBe(all.filter(r => r.id !== 'scope').map(r => r.text).join('；'));
}, 20_000);

it('元看交付的提醒：没看过是空；看过多次取最后一次，原样带上工人说了没做的', () => {
  const f = fixture(); setup(f, 1);
  expect(resultCard(f.ledger, f.ticket.id)?.judge).toEqual([]);
  event(f, 'judge', { notes: [{ item: '旧的', why: '旧的', disclosed: false }] });
  const notes = [{ item: '导出按钮', why: '你后来要的是按钮，改动里只有命令', disclosed: false }, { item: '英文版', why: '工人说没时间做', disclosed: true }];
  event(f, 'judge', { notes });
  expect(resultCard(f.ledger, f.ticket.id)?.judge).toEqual(notes);
});

it('文件夹：工人干活的目录在就给，不在就不给；仓库任务和没仓库的任务都有', () => {
  const f = fixture(); setup(f, 1);
  expect(resultCard(f.ledger, f.ticket.id)?.folder).toBe(f.repo);
  f.ledger.db.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(join(f.d, '没了'), f.latest().session_id);
  expect(resultCard(f.ledger, f.ticket.id)).not.toHaveProperty('folder');
});

it('没仓库的任务：docs 只有工人标出的关键文件（几轮合起来），没标就只留文档；artifacts 仍是全部', () => {
  const f = fixture(); const dir = join(f.d, 'task'); mkdirSync(dir);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',mandate=? WHERE id=?").run(JSON.stringify({ repo: null, task_dir: dir }), f.ticket.id);
  f.ledger.db.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(dir, f.latest().session_id);
  for (const name of ['调研.md', '成品.html', 'main.ts']) f.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,1,?)').run(name, f.ticket.id, join(dir, name), name, 'x');
  facts(f, 'w1', { outcome: 'done', task_dir: dir });
  let card = resultCard(f.ledger, f.ticket.id);
  expect(card?.plain?.docs.map(d => d.name)).toEqual(['调研.md']);
  expect(card?.plain?.artifacts).toHaveLength(3);
  expect(card?.folder).toBe(dir);
  facts(f, 'w2', { outcome: 'done', task_dir: dir, deliverables: ['成品.html'] });
  card = resultCard(f.ledger, f.ticket.id);
  expect(card?.plain?.docs.map(d => d.name)).toEqual(['成品.html']);
  f.ledger.db.prepare("UPDATE agent_files SET archived_at='x' WHERE id='成品.html'").run();
  card = resultCard(f.ledger, f.ticket.id);
  expect(card?.plain?.docs).toEqual([]);
  expect(card?.plain?.artifacts).toHaveLength(3);
});

it('没仓库的任务：没标交付物时任务目录顶层的图也进 docs，子目录里的不进；标了就只认标的', () => {
  const f = fixture(); const dir = join(f.d, 'task'); mkdirSync(join(dir, 'assets'), { recursive: true });
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',mandate=? WHERE id=?").run(JSON.stringify({ repo: null, task_dir: dir }), f.ticket.id);
  for (const name of ['总览.png', 'assets/图标.png', '说明.md']) f.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,1,?)').run(name, f.ticket.id, join(dir, name), name.split('/').at(-1), 'x');
  facts(f, 'w1', { outcome: 'done', task_dir: dir });
  expect(resultCard(f.ledger, f.ticket.id)?.plain?.docs.map(d => d.name)).toEqual(['总览.png', '说明.md']);
  // runner 没标时也写筛过的 deliverables，只是不带 deliverables_marked：图照样算。
  facts(f, 'w2', { outcome: 'done', task_dir: dir, deliverables: [join(dir, '说明.md')] });
  expect(resultCard(f.ledger, f.ticket.id)?.plain?.docs.map(d => d.name)).toEqual(['总览.png', '说明.md']);
  facts(f, 'w3', { outcome: 'done', task_dir: dir, deliverables: [join(dir, '说明.md')], deliverables_marked: true });
  expect(resultCard(f.ledger, f.ticket.id)?.plain?.docs.map(d => d.name)).toEqual(['说明.md']);
});
