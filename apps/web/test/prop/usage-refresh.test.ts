import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { Segmented } from '../../src/segmented.tsx';
import { UsageSection } from '../../src/settings/usage.tsx';
import { Limits } from '../../src/settings/usage-limits.tsx';
import { Spend } from '../../src/settings/usage-spend.tsx';
import { WeekMetrics } from '../../src/settings/week.tsx';
import { mount, nodes } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';
import { deferred, json } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());
const flush = async (page: { tree: unknown }) => { for (let i = 0; i < 8; i++) { await new Promise(r => setImmediate(r)); void page.tree; } };

it('打开用量或切到额度，读完后额度页上的读数不比这一下更旧', async () => {
  let checked = 0; let inFlight = 0; let filtered = 0;
  await forAll((d) => ({ start: d.pick(['usd', 'quota'] as const), ops: d.list(() => d.pick(['quota', 'quota', 'usd', 'tokens', 'week', 'range', 'source', 'done', 'done', 'done'] as const), 1, 14) }), async ({ start, ops }) => {
    vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout() {} });
    // 假 core：额度只有刷新接口去读，读到的是发起那一刻的时间。
    let now = 1; let cached = 0; const pending: (() => void)[] = [];
    const read = async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const asked = ++now; const d = deferred<Response>();
        pending.push(() => { cached = Math.max(cached, asked); d.resolve(new Response(null, { status: 204 })); });
        return d.promise;
      }
      const q = new URL(path, 'http://x').searchParams;
      return json({ ranges: [{ id: 'today', label: '今天' }, { id: '7d', label: '7 天' }], sources: [{ id: 'all', label: '全部' }, { id: 'yuan', label: '元' }],
        range: q.get('range') ?? 'today', source: q.get('source') ?? 'all', quotaAt: cached });
    };
    const page = mount(UsageSection as never, { ctx: { read, stamp: 0, channels: [] }, ...start === 'quota' && { item: 'quota' } } as never, { opaque: [Segmented, Limits, Spend, WeekMetrics] });
    await flush(page);
    const seg = (label: string) => nodes(page.tree).find(e => e.type === Segmented && e.props.label === label)?.props.onChange as ((v: string) => void) | undefined;
    let view: string = start; let range = 'today'; let source = 'all';
    // 打开时就该去读了，不等切过去。
    expect(pending.length).toBe(1);
    let need = 2;
    for (const op of ops) {
      if (op === 'done') pending.shift()?.();
      else if (op === 'range') { const set = seg('时间范围'); if (set) { range = range === 'today' ? '7d' : 'today'; set(range); } }
      else if (op === 'source') { const set = seg('使用方'); if (set) { source = source === 'all' ? 'yuan' : 'all'; set(source); } }
      else {
        if (op === 'quota' && view !== 'quota') { if (pending.length) inFlight++; else need = now + 1; }
        view = op; seg('查看内容')?.(op);
      }
      await flush(page);
    }
    while (pending.length) { pending.shift()?.(); await flush(page); }
    if (view === 'quota') {
      const { data } = nodes(page.tree).find(e => e.type === Limits)?.props as { data: { quotaAt: number; range: string; source: string } };
      expect(data.quotaAt).toBeGreaterThanOrEqual(need);
      expect([data.range, data.source]).toEqual([range, source]);
      checked++; if (range !== 'today' || source !== 'all') filtered++;
    }
    page.unmount();
  }, { runs: 300 });
  expect(checked).toBeGreaterThan(60);
  expect(inFlight).toBeGreaterThan(20);
  expect(filtered).toBeGreaterThan(10);
});
