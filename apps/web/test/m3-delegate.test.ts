import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { DelegationView, InboxItem, TaskView } from '@yuan/shared';
const h = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useRef: (current: unknown) => ({ current }), useEffect: () => {}, useLayoutEffect: () => {},
  useState: (initial: unknown) => { const i = h.cursor++; if (!(i in h.values)) h.values[i] = initial; return [h.values[i], (v: unknown) => { h.values[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(h.values[i]) : v; }]; },
}));
import { InboxCard, TaskStrip } from '../src/task-thread.tsx';
import { formatThreadTime } from '../src/thread-state.ts';
import { fakeOps } from './fake-ops.ts';
type E = ReactElement<{ children?: unknown; onClick?: () => Promise<void>; onChange?: (e: unknown) => void; onSubmit?: (e: unknown) => void; disabled?: boolean; dangerouslySetInnerHTML?: unknown }>;
// DelegationCard 是无状态的函数组件，测试里手动展开它，才看得到卡里的字和按钮。
function expand(e: E): unknown { return typeof e.type === 'function' && e.type.name === 'DelegationCard' ? (e.type as (p: unknown) => unknown)(e.props) : e.props.children; }
function nodes(x: unknown): E[] { if (Array.isArray(x)) return x.flatMap(nodes); if (!x || typeof x !== 'object' || !('props' in x)) return []; const e = x as E; return [e, ...nodes(expand(e))]; }
function label(x: unknown): string { if (Array.isArray(x)) return x.map(label).join(''); if (x && typeof x === 'object' && 'props' in x) return label(expand(x as E)); return typeof x === 'string' ? x : ''; }
const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => new Response('{}')); const changed = vi.fn();
const delegation: DelegationView = { id: 'd', op_id: 'q:a', ticket_id: 't', assignment_id: 'a', question: '<script>worker data</script>', answer: '保留旧 API', basis: '缩小范围', status: 'answered', superseded: false, closed: false, created_at: '2026-11-05', answered_at: '2026-11-05', overturned_at: null };
const task: TaskView = { id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: 'task', worker: 'fake', branch: null, baseline: null, status: 'completed', ticket_status: 'waiting_user', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [delegation], events: [], wording: { recorded: '', delivered: null, confirmed: null } };
beforeEach(() => { h.values = []; h.cursor = 0; read.mockClear(); changed.mockClear(); });
afterEach(() => vi.restoreAllMocks());
it.each(['answered', 'pending', 'escalated', 'overturned'] as const)('工人卡显示问题/回答/依据/时间/%s；仅answered可推翻，不走nonce', async status => {
  const tree = TaskStrip({ task: { ...task, delegations: [{ ...delegation, status }] }, events: [], read, changed, ops: fakeOps() });
  const text = label(tree); expect(text).toContain(delegation.question); expect(text).toContain(delegation.answer); expect(text).toContain(delegation.basis); expect(text).toContain(formatThreadTime(delegation.created_at));
  const button = nodes(tree).find(e => e.type === 'button' && label(e) === '推翻');
  expect(!!button).toBe(status === 'answered');
  if (button) { await button.props.onClick?.(); expect(read).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledWith('/api/tasks/t/delegations/d/overturn', expect.objectContaining({ method: 'POST' })); expect(changed).toHaveBeenCalled(); }
  expect(nodes(tree).every(e => e.props.dangerouslySetInnerHTML === undefined)).toBe(true);
});
// Banz 11-08 22:30 第 7 条：问题是气泡 + 快捷回答胶囊；core 的说明句不上卡面。
it('question卡安全文本、胶囊回答、输入框回答', async () => {
  const item: InboxItem = { id: 'question:d', kind: 'question', ref_id: 'd', body: { question: delegation.question, options: ['可以', '不行'] }, status: 'open', created_at: '', instruction: '回答只是补充，仍受原 Mandate 约束；超范围补充进入审批卡，M3 只能拒绝' };
  const render = () => { h.cursor = 0; return InboxCard({ item, read, changed }); };
  let tree = render(); expect(label(tree)).toContain(delegation.question);
  expect(label(tree)).not.toMatch(/Mandate|M3|只是补充/);
  expect(nodes(tree).every(e => e.props.dangerouslySetInnerHTML === undefined)).toBe(true);
  const pills = nodes(tree).filter(e => e.type === 'button' && (e.props as { className?: string }).className?.startsWith('pill')).map(label);
  // 快捷回答只用 core 给的选项加「你定」，不自己编「可以/不行」。
  expect(pills).toEqual(['可以', '不行', '你定', '已处理']);
  h.cursor = 0; const bare = InboxCard({ item: { ...item, body: { question: delegation.question } }, read, changed });
  expect(nodes(bare).filter(e => e.type === 'button').map(label)).toEqual(['你定', '已处理']);
  h.cursor = 0; tree = render();
  await nodes(tree).find(e => e.type === 'button' && label(e) === '不行')?.props.onClick?.();
  expect(read).toHaveBeenCalledWith('/api/inbox/question:d/answer', expect.objectContaining({ body: JSON.stringify({ text: '不行' }), method: 'POST' }));
  read.mockClear(); changed.mockClear();
  tree = render();
  const input = nodes(tree).find(e => e.type === 'input'); expect(input).toBeDefined();
  input?.props.onChange?.({ target: { value: '保留旧 API' } }); tree = render();
  nodes(tree).find(e => e.type === 'form')?.props.onSubmit?.({ preventDefault: vi.fn() });
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith('/api/inbox/question:d/answer', expect.objectContaining({ body: JSON.stringify({ text: '保留旧 API' }), method: 'POST' })));
  expect(read).toHaveBeenCalledTimes(1); await vi.waitFor(() => expect(changed).toHaveBeenCalled());
});
it('question卡有猜测时胶囊用猜测打头；线程里不带自己的输入框', () => {
  const item: InboxItem = { id: 'question:g', kind: 'question', ref_id: 'g', body: { question: '保留旧 API 吗？', guess: '保留', options: ['保留', '删掉'] }, status: 'open', created_at: '' };
  h.cursor = 0; const tree = InboxCard({ item, read, changed, bare: true });
  expect(nodes(tree).filter(e => e.type === 'button').map(label)).toEqual(['保留', '删掉', '你定', '已处理']);
  expect(nodes(tree).some(e => e.type === 'form' || e.type === 'input')).toBe(false);
});
it('终态推翻提示显示给Banz', async () => {
  read.mockResolvedValueOnce(new Response(JSON.stringify({ text: '任务已结束，要你自己看分支' })));
  const render = () => { h.cursor = 0; return TaskStrip({ task: { ...task, ticket_status: 'ended' }, events: [], read, changed, ops: fakeOps() }); };
  const button = nodes(render()).find(e => e.type === 'button' && label(e) === '推翻'); expect(button).toBeDefined();
  await button?.props.onClick?.(); expect(label(render())).toContain('任务已结束，要你自己看分支');
});
it('F2 core标记superseded时显示任务已变，不从basis猜状态', () => {
  const d = { ...delegation, status: 'escalated' as const, basis: '任意依据', superseded: true };
  const tree = TaskStrip({ task: { ...task, delegations: [d] }, events: [], read, changed, ops: fakeOps() });
  expect(label(tree)).toContain('任务状态已变，未代答'); expect(label(tree)).not.toContain('已上报给你');
});
it('F3 question卡能点已处理，调用现有resolve且刷新', async () => {
  const item: InboxItem = { id: 'question:d', kind: 'question', ref_id: 'd', body: {}, status: 'open', created_at: '' };
  const tree = InboxCard({ item, read, changed });
  const button = nodes(tree).find(e => e.type === 'button' && label(e) === '已处理'); expect(button).toBeDefined();
  await button?.props.onClick?.();
  expect(read).toHaveBeenCalledWith('/api/inbox/question:d/resolve', expect.objectContaining({ method: 'POST' })); expect(changed).toHaveBeenCalledTimes(1);
});
it('已有提问气泡的代答不重复列出；卡上没有小标题', () => {
  const d = { ...delegation, status: 'escalated' as const, answer: null, basis: '元无法可靠代答' };
  const item: InboxItem = { id: 'question:d', kind: 'question', ref_id: 'd', body: { question: d.question }, status: 'open', created_at: '' };
  h.cursor = 0; const tree = TaskStrip({ task: { ...task, delegations: [d] }, events: [], read, changed, items: [item], ops: fakeOps() });
  expect(label(tree)).not.toContain('元无法可靠代答'); expect(label(tree)).not.toContain('元代答记录');
  h.cursor = 0; const plain = TaskStrip({ task: { ...task, delegations: [d] }, events: [], read, changed, ops: fakeOps() });
  expect(label(plain)).toContain('元无法可靠代答'); expect(label(plain)).not.toContain('元代答记录');
});
it('上报后已收口的代答写「已上报给你 · 已收口」，没有答复时不画回答和依据行', () => {
  const d = { ...delegation, status: 'escalated' as const, answer: null, basis: null, closed: true };
  const text = label(TaskStrip({ task: { ...task, delegations: [d] }, events: [], read, changed, ops: fakeOps() }));
  expect(text).toContain('已上报给你 · 已收口'); expect(text).not.toContain('尚无答复'); expect(text).not.toContain('回答：'); expect(text).not.toContain('依据：');
  h.cursor = 0; const open = label(TaskStrip({ task: { ...task, delegations: [{ ...d, closed: false }] }, events: [], read, changed, ops: fakeOps() }));
  expect(open).toContain('已上报给你'); expect(open).not.toContain('已收口');
});
it('代答记录按发生时间排在对话流里，不钉在底部', () => {
  const steer = { id: 's1', text: '补充：按方案二', status: 'applied', created_at: '2026-11-06' } as unknown as TaskView['steers'][number];
  const tree = TaskStrip({ task: { ...task, steers: [steer], delegations: [delegation] }, events: [], read, changed, ops: fakeOps() });
  const text = label(tree);
  expect(text.indexOf(delegation.answer as string)).toBeGreaterThan(-1);
  expect(text.indexOf('保留旧 API')).toBeLessThan(text.indexOf('补充：按方案二'));
  h.cursor = 0; const late = label(TaskStrip({ task: { ...task, steers: [steer], delegations: [{ ...delegation, created_at: '2026-11-07' }] }, events: [], read, changed, ops: fakeOps() }));
  expect(late.indexOf('补充：按方案二')).toBeLessThan(late.indexOf('保留旧 API'));
});
