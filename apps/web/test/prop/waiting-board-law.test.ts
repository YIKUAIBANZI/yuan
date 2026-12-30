import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { InboxItem, TaskView } from '@yuan/shared';
import { ChatHead } from '../../src/chat-head.tsx';
import { DesktopNotices } from '../../src/desktop-notices.tsx';
import { Sidebar } from '../../src/sidebar.tsx';
import { Workspace } from '../../src/workspace.tsx';
import { needsYou } from '../../src/waiting.ts';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';
import { json, side, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

const task = (d: Draw, i: number): TaskView => {
  const ticket_status = d.pick(['running', 'waiting_user', 'waiting_user', 'ended'] as const);
  const waiting_on = d.pick([undefined, 'question', 'blocked', 'delegating', 'paused'] as const);
  return { id: `t${i}`, rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: `任务${i}`, worker: 'fake', branch: null, baseline: null, status: d.pick(['running', 'completed', 'failed'] as const), ticket_status,
    ...waiting_on && { waiting_on }, outcome: ticket_status === 'ended' ? 'done' : null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '', delivered: null, confirmed: null } };
};
const card = (d: Draw, i: number): InboxItem => ({ id: `i${i}`, kind: d.pick(['approval', 'question', 'alert'] as const), ref_id: null, body: {}, status: d.pick(['open', 'open', 'resolved'] as const), created_at: '2026-12-20T00:00:00Z',
  ...d.bool() && { context: { ticket_id: `t${d.int(0, 2)}`, task_title: '任务', worker: null, worktree: null, branch: null } } });

it('整块看板上黄点、标题、角标和右栏清单说的是同一个件数，清单空就都不亮', async () => {
  let lit = 0; let dark = 0; let several = 0;
  await forAll(d => ({
    tasks: Array.from({ length: d.int(0, 2) }, (_, i) => task(d, i)),
    inbox: Array.from({ length: d.pick([0, 0, 1, 2, 3]) }, (_, i) => card(d, i)),
    channels: d.pick([[], [], ['disconnected'], ['connected'], ['needs_scan', 'needs_binding']]).map((state, i) => ({ id: ['weixin', 'telegram'][i] ?? 'feishu', label: `渠道${i}`, state, owner: null })),
    skills: d.pick([0, 0, 0, 2]),
    convs: d.pick([[], [], ['idle'], ['running']]),
  }), async scene => {
    const { core, open } = world({ tasks: scene.tasks, convs: [side('main', { kind: 'main' as never, parent: null }), ...scene.convs.map((status, i) => side(`c${i}`, { task: true, status: status as never }))] });
    core.hold = ({ path, method }) => method !== 'GET' ? undefined
      : path === '/api/inbox' ? Promise.resolve(json({ items: scene.inbox }))
        : path === '/api/channels' ? Promise.resolve(json({ channels: scene.channels }))
          : path === '/api/skills' ? Promise.resolve(json({ pending: Array.from({ length: scene.skills }, () => ({})), proposals: [] })) : undefined;
    const board = await open();
    await tick(board);
    const list = board.given(Workspace).waiting.list;
    const n = list.length;
    expect(board.given(Sidebar).signals.waiting).toBe(n);
    expect(board.given(ChatHead).tasks.signals.waiting).toBe(n);
    expect(board.given(DesktopNotices).count).toBe(n);
    const said = needsYou(list);
    expect(said === null).toBe(n === 0);
    expect(document.title.includes(' · ')).toBe(n > 0);
    if (said !== null) expect(document.title.endsWith(` · ${said}`)).toBe(true);
    if (n) lit++; else dark++;
    if (n > 1) several++;
    // 掉线、待扫码的渠道和待审技能一定在清单里：数据没喂进去这条就白测。
    expect(n).toBeGreaterThanOrEqual(scene.channels.filter(c => c.state !== 'connected').length + (scene.skills ? 1 : 0));
    board.unmount();
    vi.unstubAllGlobals();
  }, { runs: 150 });
  expect(lit).toBeGreaterThan(50);
  expect(dark).toBeGreaterThan(10);
  expect(several).toBeGreaterThan(30);
});
