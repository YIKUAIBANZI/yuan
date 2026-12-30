import { describe, expect, it, vi } from 'vitest';
import type { BrainResponse, BrainView, QuotaRow, QuotaWindow } from '@yuan/shared';

vi.mock('react', async original => {
  const { fakeHooks } = await import('./intro-hooks.ts');
  const actual = await original<typeof import('react')>();
  return { ...actual, ...fakeHooks(actual) };
});

const { mount, nodes, click } = await import('./intro-harness.ts');
type El = import('./intro-harness.ts').El;
const { ALL, brainRow, firstSpan, isFlipped, QuotaPop, resetDay, resetText, toneOf, weekable } = await import('../src/quota-pop.tsx');

// 日期和钟点都按本地时间构造，换时区结果不变。2026-12-02 是周三。
const local = (day: number, hour = 9, minute = 5) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 2, 20, 30).getTime();
const win = (left_pct: number, resets_at: string | null = null): QuotaWindow => ({ left_pct, resets_at, read_at: local(2) });
const row = (p: Partial<QuotaRow>): QuotaRow => ({ id: 'x/', label: 'X', ...p });

describe('firstSpan', () => {
  it('平时先看 5 小时的', () => {
    expect(firstSpan(row({ short: win(50), week: win(10) }))).toBe('short');
    expect(firstSpan(row({ short: win(0), week: win(10) }))).toBe('short');
  });
  it('每周的用完了，5 小时还有也先看每周', () => {
    expect(firstSpan(row({ short: win(80), week: win(0) }))).toBe('week');
  });
  it('只有一条就看那条', () => {
    expect(firstSpan(row({ short: win(0) }))).toBe('short');
    expect(firstSpan(row({ week: win(40) }))).toBe('week');
  });
});

describe('看每周限额', () => {
  const both = row({ id: 'a/', short: win(50), week: win(60) });
  const other = row({ id: 'b/', short: win(0), week: win(10) });
  const spent = row({ id: 'spent/', short: win(80), week: win(0) });
  const rest = [row({ id: 's/', short: win(50) }), row({ id: 'w/', week: win(50) }), row({ id: 'y/', balance: { text: '¥3', empty: false } })];
  const rows = [both, other, spent, ...rest];

  it('指着「5h 限额」：两条都有的一起翻到每周；本来就看每周的不翻回 5 小时，钉过也不翻；只有一条或只有余额的不动', () => {
    expect(rows.filter(r => isFlipped(r, ALL, ['spent/', 's/', 'y/']))).toEqual([both, other]);
  });
  it('指着某一行只翻那一行；钉住的移开后还翻着', () => {
    expect(rows.filter(r => isFlipped(r, 'a/', []))).toEqual([both]);
    expect(rows.filter(r => isFlipped(r, null, ['b/']))).toEqual([other]);
    expect(rows.filter(r => isFlipped(r, null, []))).toEqual([]);
  });
  it('点一下全钉住的只有会翻的那几行', () => {
    expect(weekable(rows)).toEqual(['a/', 'b/']);
    expect(weekable([spent, ...rest])).toEqual([]);
  });

  async function chip(list: QuotaRow[]) {
    const read = async () => new Response(JSON.stringify({ rows: list, topups: [] }));
    const brain = { chain: ['x'], brains: [{ id: 'x', label: 'X', kind: 'api', models: [] }] } as unknown as BrainResponse;
    const m = mount(QuotaPop, { read, brain, beat: null, onManage: () => {} });
    await m.settle();
    expect(nodes(m.tree).filter(e => e.type === 'li')).toHaveLength(list.length);
    const find = () => nodes(m.tree).find(e => e.props.className === 'quota-chip') as El;
    const flipped = () => nodes(m.tree).filter(e => e.type === 'li').map(e => e.props['data-flipped'] !== undefined);
    return { find, flipped };
  }
  it('没有可翻的行时，标题旁的签只是字，不是按钮', async () => {
    expect((await chip([spent, ...rest])).find().type).toBe('span');
  });
  it('点标题旁的签：会翻的行全钉在每周，再点一下全松开', async () => {
    const c = await chip([both, other, spent]);
    click(c.find());
    expect(c.flipped()).toEqual([true, true, false]);
    expect(c.find().props['aria-pressed']).toBe(true);
    click(c.find());
    expect(c.flipped()).toEqual([false, false, false]);
    expect(c.find().props['aria-pressed']).toBe(false);
  });
});

describe('brainRow', () => {
  const rows = [row({ id: 'claude/' }), row({ id: 'antigravity-acp/Claude and GPT models', group: 'Claude and GPT' }), row({ id: 'antigravity-acp/Gemini Models', group: 'Gemini' })];
  const anti = (p: Partial<BrainView>) => ({ id: 'antigravity-acp', models: [{ id: 'gemini-helium', label: 'Gemini Helium' }, { id: 'm-opus', label: 'Claude Opus' }], ...p }) as BrainView;
  const pick = (model: string) => ({ model, effort: null });
  it('只看自家的行', () => {
    expect(brainRow(rows, { id: 'claude', models: [] } as unknown as BrainView)).toBe(rows[0]);
    expect(brainRow(rows, { id: 'codex', models: [] } as unknown as BrainView)).toBeUndefined();
  });
  it('有几组的看现在型号归哪组，型号名字对上也算', () => {
    expect(brainRow(rows, anti({ pick: pick('gemini-helium') }))).toBe(rows[2]);
    expect(brainRow(rows, anti({ pick: pick('m-opus') }))).toBe(rows[1]);
  });
  it('当大脑专门挑的型号盖过默认型号', () => {
    expect(brainRow(rows, anti({ pick: pick('m-opus'), brain_pick: pick('gemini-helium') }))).toBe(rows[2]);
  });
  it('对不上取第一组', () => {
    expect(brainRow(rows, anti({ pick: pick('mystery') }))).toBe(rows[1]);
    expect(brainRow(rows, anti({}))).toBe(rows[1]);
  });
});

describe('toneOf', () => {
  it('0 是用完，35 及以下偏少，80 及以上充足', () => {
    expect([0, 0.4, 35, 36, 79, 80, 100].map(toneOf)).toEqual(['empty', 'low', 'low', 'mid', 'mid', 'full', 'full']);
  });
});

describe('resetDay', () => {
  it('今天、明天按日历算，不按相隔几小时', () => {
    expect(resetDay(local(2, 23, 59), NOW)).toBe('今天 23:59');
    expect(resetDay(local(3, 0, 10), NOW)).toBe('明天 00:10');
  });
  it('一周内写周几', () => {
    expect(resetDay(local(4), NOW)).toBe('周五 09:05');
    expect(resetDay(local(8), NOW)).toBe('周二 09:05');
  });
  it('满七天起写日期', () => {
    expect(resetDay(local(9), NOW)).toBe('12月9日 09:05');
  });
});

describe('resetText', () => {
  it('没报重置时间就不写', () => {
    expect(resetText('short', win(50), NOW)).toBe('');
    expect(resetText('week', win(50), NOW)).toBe('');
  });
  it('5 小时的还有量：写还要多久', () => {
    expect(resetText('short', win(50, local(2, 22, 40)), NOW)).toBe('2 小时 10 分后重置');
  });
  it('5 小时的用完了、每周的：写到点的时刻', () => {
    expect(resetText('short', win(0, local(2, 22, 40)), NOW)).toBe('今天 22:40 重置');
    expect(resetText('week', win(50, local(4)), NOW)).toBe('周五 09:05 重置');
  });
});
