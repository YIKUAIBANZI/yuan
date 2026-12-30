import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { TaskView } from '@yuan/shared';
import { useBrain } from '../../src/brain.tsx';
import { AddTask } from '../../src/tasks-pane.tsx';
import { mount, nodes, renderHook } from '../intro-harness.ts';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';
import { deferred, json, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

const running = (id: string): TaskView => ({ id, rev: 1, report_mode: 'phase', assignment_ids: [], title: id, worker: 'fake', branch: null, baseline: null,
  status: 'running', ticket_status: 'open', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '', delivered: null, confirmed: null } });
const words = ['甲', ' 甲 ', '甲乙', ''];
const script = (d: Draw) => d.list(() => ({ op: d.pick(['type', 'type', 'go', 'go', 'go', 'ok', 'ok', 'fail'] as const), n: d.int(0, 3) }), 3, 12);

it('补给任务的话在路上时连点只发一次，回来只清掉框里和发出去一样的字', async () => {
  let sent = 0; let again = 0; let typed = 0; let cleared = 0;
  await forAll(script, async (steps) => {
    const waiting: ((ok: boolean) => void)[] = [];
    const { core, open } = world({ tasks: [running('t1')] });
    core.hold = call => { if (!call.path.endsWith('/steer')) return undefined; const d = deferred<Response>(); waiting.push(ok => d.resolve(ok ? json({}) : json({ error: '不行' }, 409))); return d.promise; };
    const board = await open();
    let draft = ''; let flying: string | null = null;
    for (const { op, n } of steps) {
      if (op === 'type') { draft = words[n] as string; board.composer().onDraft(draft); if (flying !== null) typed++; }
      if (op === 'go') {
        board.chatLog().onSteer('t1'); await tick(board);
        const before = waiting.length;
        board.composer().onSubmit({ preventDefault() {} } as never);
        await tick(board);
        if (flying !== null) again++;
        expect(waiting.length - before).toBe(flying === null && draft.trim() ? 1 : 0);
        if (waiting.length > before) { flying = draft.trim(); sent++; }
      }
      if ((op === 'ok' || op === 'fail') && flying !== null) {
        waiting.at(-1)?.(op === 'ok'); await tick(board);
        if (op === 'ok' && draft.trim() === flying) { draft = ''; cleared++; }
        flying = null;
      }
      await tick(board);
      expect(board.composer().draft).toBe(draft);
    }
    board.unmount();
  }, { runs: 40 });
  expect(sent).toBeGreaterThan(10);
  expect(again).toBeGreaterThan(3);
  expect(typed).toBeGreaterThan(3);
  expect(cleared).toBeGreaterThan(2);
});

it('任务页添加框：等回音时又写的字不清，只清掉刚加进去的那句', async () => {
  let typed = 0; let cleared = 0;
  await forAll(script, async (steps) => {
    const waiting: { done: (ok: boolean) => void }[] = [];
    const onAdd = () => { const d = deferred<undefined>(); waiting.push({ done: ok => ok ? d.resolve(undefined) : d.reject(new Error('不行')) }); return d.promise; };
    const page = mount(AddTask, { onAdd });
    const input = () => nodes(page.tree).find(e => e.type === 'input')?.props as { value: string; onChange: (e: unknown) => void };
    const form = () => nodes(page.tree).find(e => e.type === 'form')?.props as { onSubmit: (e: unknown) => void };
    let draft = ''; let flying: string | null = null;
    for (const { op, n } of steps) {
      if (op === 'type') { draft = words[n] as string; input().onChange({ target: { value: draft } }); if (flying !== null) typed++; }
      if (op === 'go') {
        const before = waiting.length; form().onSubmit({ preventDefault() {} });
        expect(waiting.length - before).toBe(flying === null && draft.trim() ? 1 : 0);
        if (waiting.length > before) flying = draft.trim();
      }
      if ((op === 'ok' || op === 'fail') && flying !== null) {
        waiting.at(-1)?.done(op === 'ok'); await page.settle();
        if (op === 'ok' && draft.trim() === flying) { draft = ''; cleared++; }
        flying = null;
      }
      expect(input().value).toBe(draft);
    }
  }, { runs: 400 });
  expect(typed).toBeGreaterThan(20);
  expect(cleared).toBeGreaterThan(10);
});

it('权限卡怎么连点批和拒，同一张卡在路上的写请求最多一个', async () => {
  let repeats = 0; let posts = 0; let run = 0;
  await forAll((d) => d.list(() => ({ card: d.int(0, 2), act: d.pick(['approve', 'reject', 'approve', 'reject', 'back'] as const) }), 2, 20), async (steps) => {
    run++;
    const flying = new Map<string, (() => void)[]>();
    const read = async (path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({ brains: [], order: [] });
      const card = path.split('/')[4] as string; const d = deferred<Response>(); posts++;
      flying.set(card, [...flying.get(card) ?? [], () => d.resolve(json({}))]);
      return d.promise;
    };
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} });
    const brain = renderHook(() => useBrain(read));
    for (const { card, act } of steps) {
      const id = `c${run}-${card}`;
      if (act === 'back') { flying.get(id)?.shift()?.(); await tick(); }
      else { if (flying.get(id)?.length) repeats++; brain.result.decide(id, act); }
      expect(flying.get(id)?.length ?? 0).toBeLessThanOrEqual(1);
    }
    for (const left of flying.values()) left.forEach(f => f());
    await tick(); brain.unmount();
  }, { runs: 100 });
  expect(posts).toBeGreaterThan(100);
  expect(repeats).toBeGreaterThan(50);
});
