import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { Segmented } from '../../src/segmented.tsx';
import { UsageSection } from '../../src/settings/usage.tsx';
import { Families } from '../../src/settings/usage-families.tsx';
import { Heat, Hours } from '../../src/settings/usage-heat.tsx';
import { Limits } from '../../src/settings/usage-limits.tsx';
import { Roles, Split } from '../../src/settings/usage-rows.tsx';
import { mount, nodes } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';
import { deferred, json } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());
const flush = async (page: { tree: unknown }) => { for (let i = 0; i < 8; i++) { await new Promise(r => setImmediate(r)); void page.tree; } };

const DAYS = ['2026-12-01', '2026-12-02'];
type Seen = { range: string; day?: string; quotas: { quotas: { read_at: number }[] }[] };

it('打开用量就读一次额度；读的过程中换时间段或选某天，读完后显示新选的那段和读到的额度', async () => {
  let checked = 0; let inFlight = 0; let picked = 0;
  await forAll((d) => d.list(() => d.pick(['range', 'day', 'done'] as const), 1, 12), async (ops) => {
    vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout() {} });
    // 假 core：额度只有刷新接口去读，读到的是发起那一刻的时间。
    let now = 1; let cached = 0; let posts = 0; const pending: (() => void)[] = [];
    const read = async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts++;
        const asked = ++now; const d = deferred<Response>();
        pending.push(() => { cached = Math.max(cached, asked); d.resolve(new Response(null, { status: 204 })); });
        return d.promise;
      }
      const q = new URL(path, 'http://x').searchParams;
      const day = q.get('day');
      return json({ range: q.get('range') ?? '7d', ranges: [{ id: '7d', label: '7 天' }, { id: '30d', label: '30 天' }], ...day && { day },
        total: { tokens: 0, usd: null, estimated: false, unpriced_tokens: 0, turns: 0, tickets: 0 }, families: [], models: [], roles: [], split: {},
        calendar: { days: DAYS, since: DAYS[0], families: [] }, limits: {}, quotas: [{ id: 'claude', label: 'Claude', tone: 1, quotas: [{ read_at: cached }] }] });
    };
    const page = mount(UsageSection as never, { ctx: { read, stamp: 0, channels: [] }, nav: {} } as never, { opaque: [Segmented, Families, Heat, Hours, Limits, Split, Roles] });
    await flush(page);
    const props = <T>(type: unknown) => nodes(page.tree).find(e => e.type === type)?.props as T;
    const setRange = (v: string) => (nodes(page.tree).find(e => e.type === Segmented && e.props.label === '时间范围')?.props.onChange as (v: string) => void)(v);
    // 打开时就该去读了，不等点刷新。
    expect(posts).toBe(1);
    let range = '7d'; let day: string | undefined; let changed = false;
    for (const op of ops) {
      if (op === 'done') pending.shift()?.();
      else {
        if (pending.length) changed = true;
        if (op === 'range') { range = range === '7d' ? '30d' : '7d'; day = undefined; setRange(range); }
        else { day = day === DAYS[0] ? DAYS[1] : DAYS[0]; props<{ onDay: (v: string) => void }>(Heat).onDay(day as string); }
      }
      await flush(page);
    }
    while (pending.length) { pending.shift()?.(); await flush(page); }
    const { data } = props<{ data: Seen }>(Limits);
    expect([data.range, data.day]).toEqual([range, day]);
    expect(props<{ range: string; day: string | null }>(Heat)).toMatchObject({ range, day: day ?? null });
    expect(data.quotas[0]?.quotas[0]?.read_at).toBe(2);
    expect(posts).toBe(1);
    checked++; if (changed) inFlight++; if (day !== undefined) picked++;
    page.unmount();
  }, { runs: 300 });
  expect(checked).toBe(300);
  expect(inFlight).toBeGreaterThan(100);
  expect(picked).toBeGreaterThan(50);
});
