import { expect, test } from 'vitest';
import { forgetMandate, forgetScrub } from '../../src/memory/forget.ts';
import { forAll, type Draw } from './kit.ts';

const PIECES = ['a', 'e', 't', 'x', '7', '0', '中', ' ', '"', '\\', '/', 'text', 'id', 'src', '{', '}', ':', ','];
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const value = (d: Draw, depth: number): Json => {
  const kind = d.int(0, depth > 0 ? 5 : 3);
  if (kind === 0) return d.text(PIECES, 5);
  if (kind === 1) return d.int(0, 7070);
  if (kind === 2) return d.pick([true, null]);
  if (kind === 3) return d.text(PIECES, 3);
  if (kind === 4) return d.list(x => value(x, depth - 1), 0, 3);
  return Object.fromEntries(d.list(x => [x.pick(['text', 'id', 'kind', 'note7']), value(x, depth - 1)] as const, 0, 3));
};
/** 解开之后的每个字符串、键和数。 */
const leaves = (v: unknown): string[] => typeof v === 'string' || typeof v === 'number' ? [String(v)]
  : Array.isArray(v) ? v.flatMap(leaves)
    : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...leaves(x)]) : [];
const MARK = '[已忘掉]';

test('忘掉任意词以后 JSON 列仍解得开，解开后哪儿都没有那个词', async () => {
  const seen = { quoted: 0, numeric: 0, key: 0 };
  await forAll(d => ({ doc: { text: value(d, 2), note: value(d, 2) }, term: d.text(PIECES, 3).trim() || '7' }), ({ doc, term }) => {
    // 占位符自己带的字忘不掉。
    if (MARK.includes(term) || `"${MARK}"`.includes(term)) return;
    const raw = JSON.stringify(doc);
    if (!raw.includes(term)) return;
    if (/["\\]/.test(term)) seen.quoted++;
    if (/^\d+$/.test(term)) seen.numeric++;
    if ('text note id kind'.includes(term)) seen.key++;
    for (const out of [forgetScrub(raw, [term], []), forgetMandate(raw, [term], [])]) {
      const kept = leaves(JSON.parse(out)).filter(s => s !== MARK && !['src_event_ids', 'forgotten'].includes(s));
      expect(kept.filter(s => s.includes(term)), out).toEqual([]);
    }
  }, { runs: 1500 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(15);
});

test('词只出现在值里时，别的字段和结构原样留着，带引号反斜线也一样', async () => {
  let shaped = 0;
  await forAll(d => {
    const term = `Z${d.text(['"', '\\', '中', 'Q', ':', ' '], 3)}Z`;
    const safe = () => d.text(['a', '中', '"', '\\', ' '], 4);
    const slots = d.list(x => ({ hit: x.bool(), a: safe(), b: safe(), n: x.int(0, 99) }), 1, 5);
    return { term, slots };
  }, ({ term, slots }) => {
    const doc = (fill: (s: typeof slots[number]) => string) => ({ repo: '/r', rows: slots.map(s => ({ n: s.n, said: fill(s), list: [fill(s), s.a] })) });
    const raw = JSON.stringify(doc(s => s.hit ? `${s.a}${term}${s.b}` : s.b));
    const expected = doc(s => s.hit ? MARK : s.b);
    expect(JSON.parse(forgetScrub(raw, [term], []))).toEqual(expected);
    expect(JSON.parse(forgetMandate(raw, [term], []))).toEqual({ ...expected, src_event_ids: [], forgotten: true });
    if (slots.some(s => s.hit) && /["\\]/.test(term)) shaped++;
  });
  expect(shaped).toBeGreaterThan(50);
});
