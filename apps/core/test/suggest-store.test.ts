import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { closeSuggestion, closedTitles, lastSuggestedAt, liveSuggestions, replaceSuggestions } from '../src/suggest/store.ts';

const NOW = new Date('2026-12-02T02:00:00.000Z');
const DAY = 86_400_000;
const item = (t: string) => ({ title: t, why: `${t}的理由`, ask: `帮我${t}` });

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });
function rig() {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-suggest-')));
  opened.push(ledger);
  const status = (title: string) => (ledger.db.prepare('SELECT status FROM suggestions WHERE title=? ORDER BY rowid DESC').get(title) as { status: string }).status;
  return { ledger, status };
}

describe('推荐的表', () => {
  it('live 的按放进去的先后给，只带 id、title、why、ask', () => {
    const { ledger } = rig();
    replaceSuggestions(ledger, [item('甲'), item('乙'), item('丙')], NOW);
    const live = liveSuggestions(ledger);
    expect(live.map((s) => s.title)).toEqual(['甲', '乙', '丙']);
    expect(Object.keys(live[0] as object).sort()).toEqual(['ask', 'id', 'title', 'why']);
  });

  it('新一批整批顶掉旧的：旧的是 stale；新一批是空的也一样', () => {
    const { ledger, status } = rig();
    replaceSuggestions(ledger, [item('甲'), item('乙')], NOW);
    replaceSuggestions(ledger, [item('丙')], new Date(NOW.getTime() + 1000));
    expect(liveSuggestions(ledger).map((s) => s.title)).toEqual(['丙']);
    expect([status('甲'), status('乙')]).toEqual(['stale', 'stale']);
    replaceSuggestions(ledger, [], new Date(NOW.getTime() + 2000));
    expect(liveSuggestions(ledger)).toEqual([]);
    expect(status('丙')).toBe('stale');
  });

  it('点去做、点不要了：这条不再 live，状态记着；同一条再点没有效果，别的条不受影响', () => {
    const { ledger, status } = rig();
    replaceSuggestions(ledger, [item('甲'), item('乙'), item('丙')], NOW);
    const [a, b] = liveSuggestions(ledger);
    expect(closeSuggestion(ledger, (a as { id: string }).id, 'taken', NOW)).toBe(true);
    expect(closeSuggestion(ledger, (b as { id: string }).id, 'dropped', NOW)).toBe(true);
    expect(closeSuggestion(ledger, (a as { id: string }).id, 'dropped', NOW)).toBe(false);
    expect(closeSuggestion(ledger, 'sg-nope', 'taken', NOW)).toBe(false);
    expect([status('甲'), status('乙')]).toEqual(['taken', 'dropped']);
    expect(liveSuggestions(ledger).map((s) => s.title)).toEqual(['丙']);
  });

  it('被换掉的（stale）点不了', () => {
    const { ledger } = rig();
    replaceSuggestions(ledger, [item('甲')], NOW);
    const [old] = liveSuggestions(ledger);
    replaceSuggestions(ledger, [item('乙')], NOW);
    expect(closeSuggestion(ledger, (old as { id: string }).id, 'taken', NOW)).toBe(false);
  });

  it('不再提的清单：近 30 天点过去做的、点了不要了的，分开给；30 天前的和换掉的不算', () => {
    const { ledger } = rig();
    const at = (days: number) => new Date(NOW.getTime() - days * DAY);
    for (const [t, how, ago] of [['做了', 'taken', 3], ['不要', 'dropped', 5], ['很早做了', 'taken', 40]] as const) {
      replaceSuggestions(ledger, [item(t)], at(ago));
      closeSuggestion(ledger, (liveSuggestions(ledger)[0] as { id: string }).id, how, at(ago));
    }
    replaceSuggestions(ledger, [item('换掉的')], at(1));
    replaceSuggestions(ledger, [item('现在的')], at(0));
    expect(closedTitles(ledger, NOW)).toEqual({ taken: ['做了'], dropped: ['不要'] });
  });

  it('上一批想的时间：没有是 null，有了是最新一条的时间', () => {
    const { ledger } = rig();
    expect(lastSuggestedAt(ledger)).toBeNull();
    replaceSuggestions(ledger, [item('甲')], NOW);
    const later = new Date(NOW.getTime() + 60_000);
    replaceSuggestions(ledger, [item('乙')], later);
    expect(lastSuggestedAt(ledger)).toBe(later.toISOString());
  });
});
