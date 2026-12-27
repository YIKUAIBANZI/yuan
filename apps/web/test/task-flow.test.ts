import { beforeEach, expect, it, vi } from 'vitest';
import type { StepTool, TaskTranscriptEntry, TaskView } from '@yuan/shared';
// 没有 DOM：放大要圈焦点、听键盘，这里不测它。
vi.mock('../src/use-zoom.ts', () => ({ useZoom: () => [false, () => undefined] }));
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { TaskStrip } from '../src/task-thread.tsx';
import { Markdown } from '../src/markdown.tsx';
import { click, mount, nodes, text, type El } from './intro-harness.ts';
const { fakeOps } = await import('./fake-ops.ts');

const task: TaskView = { id: 't', rev: 1, assignment_ids: ['a'], report_mode: 'phase', title: 'task', worker: 'fake', branch: null, baseline: null, status: 'completed', ticket_status: 'ended', outcome: 'end', accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '任务已记下', delivered: null, confirmed: '工人已结束' } };
const said = (id: number, at: string, body: string, final?: true) => ({ kind: 'said' as const, id, at, text: body, ...final && { final } });
const tools = (id: number, at: string, ...steps: [StepTool, string][]) => ({ kind: 'tools' as const, id, at, steps: steps.map(([tool, t], i) => ({ id: id + i, at, text: t, tool })) });
const T = (m: number) => `2026-11-05T10:0${m}:00Z`;
let entries: TaskTranscriptEntry[] = [];
const read = vi.fn(async (path: string) => path.endsWith('/transcript') ? new Response(JSON.stringify({ entries, through: 1 }))
  : path.startsWith('/api/ui/steps/') ? new Response(JSON.stringify({ command: 'pnpm check', output: '全绿' })) : new Response('{}', { status: 404 }));
beforeEach(() => { entries = []; });
async function open(over: Partial<TaskView> = {}) {
  const strip = mount(TaskStrip as never, { task: { ...task, ...over }, events: [], read, changed: vi.fn(), ops: fakeOps() } as never, { opaque: [Markdown] });
  await strip.settle();
  return strip;
}
const all = (strip: Awaited<ReturnType<typeof open>>) => nodes(strip.tree);
const cls = (e: El) => String(e.props.className ?? '');
const kids = (strip: Awaited<ReturnType<typeof open>>, name: string) => all(strip).filter(e => cls(e).split(' ').includes(name));
// 从上到下的几种行：过程里的一站、交代、你补的话。
const flowOf = (strip: Awaited<ReturnType<typeof open>>) => all(strip).filter(e => ['trail-node', 'handback', 'said steer'].includes(cls(e)));
const expanded = (e: El | undefined) => (e?.props as { 'aria-expanded'?: boolean })['aria-expanded'];

it('工人说要做什么就是一站，跟着的工具是它的步骤；收着只有标题，点开才列步骤，再点一步才取原始内容', async () => {
  entries = [said(1, T(0), '先看 **README**。确认怎么跑'), tools(2, T(1), ['read', 'Read README.md'], ['edit', 'Edit a.ts'], ['run', 'Bash pnpm check']), said(5, T(4), '改好了', true)];
  const strip = await open();
  expect(flowOf(strip).map(cls)).toEqual(['trail-node', 'handback']);
  // 改了东西比读了东西要紧，图标跟着它。
  expect(flowOf(strip)[0]?.props['data-tool']).toBe('edit');
  expect(text(kids(strip, 'trail-title')[0])).toBe('先看 README');
  expect(kids(strip, 'trail-step')).toEqual([]);
  click(kids(strip, 'trail-head')[0]);
  expect(kids(strip, 'step-text').map(e => [e.props['data-event-id'], text(e)])).toEqual([[2, 'Read README.md'], [3, 'Edit a.ts'], [4, 'Bash pnpm check']]);
  expect(read.mock.calls.some(([path]) => path.startsWith('/api/ui/steps/'))).toBe(false);
  click(kids(strip, 'step-row')[2]); await strip.settle();
  expect(read).toHaveBeenCalledWith('/api/ui/steps/4');
  expect(text(kids(strip, 'step-output')[0])).toBe('全绿');
});
it('没说话就动手的那一站，标题写干了几样；只有一步就写那一步，点开直接摊着', async () => {
  entries = [tools(2, T(1), ['read', 'Read a'], ['read', 'Read b'], ['run', 'Bash x'])];
  expect(text(kids(await open(), 'trail-title')[0])).toBe('跑了 1 条命令，读了 2 个文件');
  entries = [tools(2, T(1), ['read', 'Read README.md'])];
  const strip = await open();
  expect(text(kids(strip, 'trail-title')[0])).toBe('Read README.md');
  click(kids(strip, 'trail-head')[0]);
  expect(expanded(kids(strip, 'step-row')[0])).toBe(true);
});
it('交代：标明是谁说的，一句结论单独放大，给 core 看的标记行不显示', async () => {
  entries = [said(1, T(0), '登录页改好了\n\n- [x] 跑了单测\n\nYUAN_DELIVERABLES: []', true)];
  const strip = await open();
  expect(text(kids(strip, 'handback-by')[0])).toBe('fake 说');
  expect(text(kids(strip, 'handback-lead')[0])).toBe('登录页改好了');
  expect(all(strip).find(e => e.type === Markdown)?.props.text).toBe('- [x] 跑了单测');
});
it('你补的话按时间插在对话流里；交代过又接着做的，前一轮的过程收成一行', async () => {
  entries = [said(1, T(0), '开始'), tools(2, T(1), ['edit', 'Edit a.ts']), said(3, T(2), '好了', true), said(6, T(4), '再改'), tools(7, T(5), ['edit', 'Edit b.ts']), said(9, T(6), '都好了', true)];
  const strip = await open({ steers: [{ id: 's1', text: '顺便改下标题', status: 'delivered', created_at: T(3), wording: '' }] });
  expect(flowOf(strip).map(cls)).toEqual(['handback', 'said steer', 'trail-node', 'handback']);
  const fold = () => kids(strip, 'trail-fold')[0];
  expect(text(fold())).toMatch(/^过程 · 1 步/);
  click(fold());
  expect(kids(strip, 'trail-title').map(text)).toEqual(['开始', '再改']);
});
it('没有对话流时什么都不画', async () => {
  expect(flowOf(await open())).toEqual([]);
});
