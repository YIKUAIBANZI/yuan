import { beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import type { TaskView, WorkerEvent } from '@yuan/shared';
const h = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, effects: false }));
// 没有 DOM：放大要圈焦点、听键盘，这里不测它。
vi.mock('../src/use-zoom.ts', () => ({ useZoom: () => [false, () => undefined] }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: (initial: unknown) => { const i = h.cursor++; if (!(i in h.values)) h.values[i] = initial; return [h.values[i], (value: unknown) => { h.values[i] = typeof value === 'function' ? (value as (p: unknown) => unknown)(h.values[i]) : value; }]; },
  useRef: (current: unknown) => ({ current }), useEffect: (fn: () => unknown) => { if (h.effects) void fn(); }, useLayoutEffect: () => {},
}));
import { ResultCard, TaskStrip, compactFact, type ReviewState } from '../src/task-thread.tsx';
import type { ResultCardResponse } from '@yuan/shared';
import { describeApproval } from '@yuan/shared';
import * as threads from '../src/thread-state.ts';
import { fakeOps } from './fake-ops.ts';
type E = ReactElement<{ children?: unknown; onClick?: () => unknown; 'aria-label'?: string; 'data-event-id'?: number; className?: string; steps?: unknown }>;
function nodes(x: unknown): E[] { if (Array.isArray(x)) return x.flatMap(nodes); if (!x || typeof x !== 'object' || !('props' in x)) return []; const e = x as E; return [e, ...nodes(e.props.children)]; }
function text(x: unknown): string { if (Array.isArray(x)) return x.map(text).join(''); if (x && typeof x === 'object' && 'props' in x) return text((x as E).props.children); return typeof x === 'string' || typeof x === 'number' ? String(x) : ''; }
const task: TaskView = { id: 't', rev: 1, assignment_ids: ['a'], report_mode: 'phase', title: 'task', worker: 'fake', branch: null, baseline: null, status: 'completed', ticket_status: 'ended', outcome: 'end', accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '任务已记下', delivered: null, confirmed: '工人已结束' } };
const event = (id: number, kind = 'tool_call', value = `事件${id}`): WorkerEvent => ({ id, assignment_id: 'a', kind, payload: JSON.stringify({ title: value, content: { text: value } }), at: '' });
const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(); const changed = vi.fn();
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
let currentTask = task; let events: WorkerEvent[] = [];
const render = (debug = false) => { h.cursor = 0; return TaskStrip({ task: currentTask, events, read, changed, debug, ops: fakeOps() }); };
beforeEach(() => { h.values = []; currentTask = task; events = []; read.mockReset(); changed.mockReset(); });

it('调试面板里是全部原始事件，碎片和标记都当纯文本', () => {
  events = [event(7,'message_chunk','<script>data</script>')];
  expect(renderToStaticMarkup(render(true))).toContain('&lt;script&gt;data&lt;/script&gt;');
  expect(text(render())).not.toContain('原始详情');
});
it('describeApproval：工人数据畸形时不崩、不猜，只取已知字段', () => {
  const card=(action:string,detail:unknown,worker:string|null='fake')=>describeApproval({id:'i',kind:'approval',status:'open',created_at:'',body:{},context:{task_title:'t',worker,worktree:null,branch:null},approval:{id:'a',ticket_id:'t',action,status:'pending',detail}} as never);
  expect(card('worker_permission',{action:'push',request:{toolCall:{title:'Bash',rawInput:{command:'git push'}}}})).toEqual({title:'fake 请求推送代码',scope:'git push',attempted:null});
  // b：推到哪个分支——命令里的 refspec 优先，其次任务分支；c：不带括号解释，未尝试走 attempted。
  expect(card('worker_permission',{action:'push',request:{toolCall:{rawInput:{command:'git -C /w push origin HEAD:refs/heads/yuan/a'}}}})).toEqual({title:'fake 请求推送到 yuan/a 分支',scope:'git -C /w push origin HEAD:refs/heads/yuan/a',attempted:null});
  expect(card('worker_permission',{action:'push',attempted:false,latest_commit:'abc1234'})).toEqual({title:'fake 请求推送代码',scope:'推送代码',attempted:false});
  expect(card('worker_permission',{action:'push',attempted:true,request:{toolCall:{rawInput:{command:'git push origin main'}}}})).toEqual({title:'fake 请求推送到 main 分支',scope:'git push origin main',attempted:true});
  expect(card('worker_permission',{action:'merge',request:{toolCall:{title:'合并'}}},null)).toEqual({title:'工人 要合并分支',scope:'合并',attempted:null});
  expect(card('steer_action',{text:'顺便发布',categories:['publish',5,null]})).toEqual({title:'你补的这句要让工人发布包',scope:'顺便发布',attempted:null});
  for(const bad of [null,'x',5,[],{action:{},request:'x'},{request:{toolCall:5}},{request:{toolCall:{rawInput:{command:{}}}}}])expect(card('worker_permission',bad)).toEqual({title:'fake 要做超范围的操作',scope:null,attempted:null});
  // 原型链上的键不能被当成动作标签。
  expect(card('worker_permission',{action:'constructor'}).title).toBe('fake 要constructor');
  expect(card('steer_action',{})).toEqual({title:'你补的这句要让工人做超范围的事',scope:null,attempted:null});
});
it('打开任务详情就取对话流，不再分页', async () => {
  h.effects = true;
  read.mockImplementation(async path => path.endsWith('/transcript') ? json({ entries: [{ kind: 'said', id: 1, at: '2026-11-05T10:00:00Z', text: '好' }], through: 1 }) : json({}, 404));
  render();
  await vi.waitFor(() => expect(read.mock.calls.map(c => c[0])).toContain('/api/ui/tasks/t/transcript'));
  expect(read.mock.calls.some(c => String(c[0]).includes('after='))).toBe(false);
  h.effects = false;
});
// 做完了没标完成的任务：详情页头一个图标钮，一步完成，只走 nonce + 特权路由。
const doneButton = (tree: unknown) => nodes(tree).find(e => e.props['aria-label'] === '标记为已完成');
it('标记为已完成：只走 nonce + 特权路由，core 新快照确认前不显示已完成', async () => {
  read.mockResolvedValueOnce(json({nonce:'n'})).mockResolvedValueOnce(json({accepted_at:'2026-11-05T12:00:00Z'}));
  await doneButton(render())?.props.onClick?.();
  await vi.waitFor(()=>expect(changed).toHaveBeenCalledOnce());
  expect(read.mock.calls.filter(c => String(c[0]).startsWith('/api/privileged'))).toHaveLength(2);
  expect(read.mock.calls[0]).toEqual(['/api/privileged/nonces',expect.objectContaining({body:JSON.stringify({card_kind:'accepted',card_id:'t'})})]);
  expect(read.mock.calls[1]).toEqual(['/api/privileged/tasks/t/accepted',expect.objectContaining({body:JSON.stringify({nonce:'n',confirm_method:'session_nonce'})})]);
  expect(text(render())).not.toContain('已完成 ·');
  currentTask={...task,accepted_at:'2026-11-05T12:00:00Z'}; expect(text(render())).toContain('已完成 ·');
  expect(doneButton(render())).toBeUndefined();
});
it('标记完成失败不能报成功', async () => {
  read.mockResolvedValueOnce(json({nonce:'n'})).mockResolvedValueOnce(json({error:'nonce_invalid'},409));
  await doneButton(render())?.props.onClick?.();
  await vi.waitFor(()=>expect(text(render())).toContain('nonce_invalid'));
  expect(changed).not.toHaveBeenCalled(); expect(text(render())).not.toContain('已完成 ·');
});
it.each([
  ['done', 'completed', 'ended', true], ['end', 'completed', 'ended', true],
  ['failed', 'failed', 'ended', false], ['cancelled', 'stopped', 'ended', false],
  ['done', 'completed', 'waiting_user', false], [null, 'running', 'running', false],
] as const)('完成钮：outcome=%s status=%s ticket=%s 时显示=%s', (outcome, status, ticket_status, shown) => {
  currentTask = { ...task, outcome, status, ticket_status } as TaskView;
  expect(doneButton(render()) !== undefined).toBe(shown);
});
it('已经标过完成、丢了分支、被后一步用到的任务没有完成钮', () => {
  for (const over of [{ accepted_at: '2026-11-05T12:00:00Z' }, { branch_discarded_at: '2026-11-05T12:00:00Z' }, { used_by: 'tkt-b' }]) {
    currentTask = { ...task, outcome: 'done', ...over } as TaskView;
    expect(doneButton(render())).toBeUndefined();
  }
});
const card: ResultCardResponse = { id: 't', summary: '', judge: [], did: [
  { id: 'files', kind: 'did', text: '改了 3 个文件，+3 −0', source: 'git diff --stat', evidence: 'a.ts | 3 +++' },
  { id: 'commits', kind: 'did', text: '提交 2 次', source: 'git log', evidence: 'abc fix' },
  { id: 'tests', kind: 'did', text: '测试通过（pnpm check）', source: 'ledger', evidence: 'exit 0' },
], not: [{ id: 'push', kind: 'no', text: '没有推送', source: 'git ls-remote', evidence: '' }] };
const renderCard = (review?: Parameters<typeof ResultCard>[0]['review']) => { h.cursor = 0; return ResultCard({ card, review }); };
it('结果卡事实格：改动/提交/推送/测试短值，有依据的格子才是按钮，点开看依据，再点收起', () => {
  let tree = renderCard({ files: [] });
  const row = (t: unknown, id: string) => nodes(t).find(e => (e.props as { 'data-row'?: string })['data-row'] === id && String((e.props as { className?: string }).className ?? '') === 'fact');
  const cells = nodes(tree).filter(e => String((e.props as { className?: string }).className ?? '') === 'fact');
  expect(cells.map(e => (e.props as { 'data-row'?: string })['data-row'])).toEqual(['files','commits','push','tests','perm']);
  expect(cells.map(text)).toEqual(['改动3 个文件 +3 −0','提交2 次','推送没有','测试通过','会以你的权限运行的文件没有']);
  expect(text(tree)).not.toContain('来源');
  // 没有可看的东西就是普通块，不做成按钮。
  expect(row(tree, 'perm')?.type).toBe('div');
  expect(row(tree, 'commits')?.type).toBe('button');
  row(tree, 'commits')?.props.onClick?.(); tree = renderCard({ files: [] });
  expect(text(tree)).toContain('来源 · git log'); expect(text(tree)).toContain('abc fix');
  row(tree, 'commits')?.props.onClick?.(); expect(text(renderCard({ files: [] }))).not.toContain('来源');
});
it.each([
  ['files', { files: [{ path: 'test/危险.ts', kind: 'test' }] }, '1 个文件', 'test/危险.ts'],
  ['empty', { files: [] }, '没有', null],
  ['missing', { files: null, reason: '改动读取失败' }, '没读到', '改动读取失败'],
  ['discarded', { files: null, reason: '分支已丢弃' }, '没读到', '分支已丢弃'],
  ['loading', undefined, '…', null],
] as [string, ReviewState, string, string | null][])('权限文件格 %s', (_, review, value, evidence) => {
  let tree = renderCard(review);
  const perm = nodes(tree).find(e => (e.props as { 'data-row'?: string })['data-row'] === 'perm');
  expect(text(perm)).toBe(`会以你的权限运行的文件${value}`);
  perm?.props.onClick?.(); tree = renderCard(review);
  if (evidence) expect(text(tree)).toContain(evidence);
  // 第 69 条：清单只覆盖四类文件，点开时说清普通源码同样会执行。
  if (_ === 'files') expect(text(tree)).toContain('普通源码被测试引用时同样会执行');
});
it.each([
  ['files', '改了 3 个文件，+3 −0', '3 个文件 +3 −0'], ['files', '没有改文件', '没有'],
  ['commits', '提交 2 次（abc、def）', '2 次'], ['push', '推送了：origin/x', '已推送'], ['push', '没有推送', '没有'],
  ['tests', '测试没通过', '没通过'], ['tests', '测试通过', '通过'], ['tests', '测试没跑', '没跑'],
  ['denied', '拦下 2 个动作', '2 个'], ['scope', '只动了任务目录', '只在任务目录'], ['other', '原样', '原样'],
])('compactFact %s「%s」→%s', (id, input, value) => { expect(compactFact(id, input).value).toBe(value); });
it('线索时间格式稳定', () => {
  const now=new Date(2026,10,5,15);
  expect(threads.formatThreadTime(new Date(2026,10,5,9,3).toISOString(),now)).toBe('今天 09:03');
  expect(threads.formatThreadTime(new Date(2026,1,8,9,3).toISOString(),now)).toBe('2月8日 09:03');
  expect(threads.formatThreadTime(new Date(2025,1,8).toISOString(),now)).toBe('2025-02-08');
  expect(threads.formatThreadTime('bad date',now)).toBe('bad date');
});
