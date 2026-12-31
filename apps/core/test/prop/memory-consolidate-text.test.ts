import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll, type Draw } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function setup() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const run = async (actions: unknown[]) => {
    f.fake.plan.length = 0; f.fake.plan.push({ text: JSON.stringify({ actions }) });
    return consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
  };
  const items = (file = 'profile.md') => parseMemory(f.writer.readMemory(file).text).items;
  return { ...f, run, items };
}
const add = (text: string, src: string[], extra: object = {}) => ({ op: 'add', kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text, condition: null, src, ...extra });

const HEDGE = ['但是', '但', '除非', '如果', '不过', '只有', '要是', '不行', '以外', '的话', '时候'];
const WORD = ['香菜', '火锅', '周末', '上海', '加班', '咖啡', ' ', 'ok', '？'];

test('条目文字带不带条件词、和原话是否逐字相同，都照样写进和改进记忆', async () => {
  const f = setup(); let hedged = 0; let total = 0;
  await forAll(d => d.list(x => ({ said: x.text([...WORD, ...HEDGE], 8), text: x.text([...WORD, ...HEDGE], 6), update: x.text([...WORD, ...HEDGE], 6) }), 1, 6), async cases => {
    const tag = () => `n${total++}`;
    const written = cases.map(c => ({ ...c, src: [f.writer.user(`${c.said || '话'}。`).event_id], text: `${tag()} ${c.text}项` }));
    const first = await f.run(written.map(c => add(c.text, c.src)));
    expect(first).toMatchObject({ status: 'ok', actions: { add: written.length } });
    const ids = written.map(c => f.items().find(i => i.text === c.text)?.id);
    const src = f.writer.user('又说').event_id;
    const changed = written.map((c, i) => ({ op: 'update', id: ids[i], text: `${c.text} ${c.update}改`, condition: null, src: [src] }));
    expect(await f.run(changed)).toMatchObject({ status: 'ok', actions: { update: written.length } });
    for (const c of changed) expect(f.items().find(i => i.id === c.id)?.text).toBe(c.text);
    hedged += cases.filter(c => HEDGE.some(h => c.said.includes(h) !== c.text.includes(h))).length;
  }, { runs: 2, seed: 3 });
  expect(hedged).toBeGreaterThan(5);
});

const SEP = ['，', ',', '；', ';', '。', '、'];
const CLAUSE = ['生的不行', '周末除外', '线上挂了除外', '只限工作日', '晚上才行', '在家的时候'];
/** 条件里的子句互不相同：同一句写两遍是另一条定律。 */
const conditionCase = (d: Draw) => {
  const inText = CLAUSE.filter(() => d.int(0, 3) === 0);
  const clauses = CLAUSE.filter(() => d.bool());
  const condition = d.bool() ? clauses.map(c => `${d.bool() ? ' ' : ''}${c}${d.pick(SEP)}`).join('') : clauses.join(d.pick(SEP));
  return { inText, clauses, condition: d.int(0, 5) === 0 ? null : condition };
};
const count = (s: string, part: string) => s.split(part).length - 1;

test('条件的每个子句最后恰好出现一次，原文原样保留，没有条件就不追加', async () => {
  const f = setup(); let n = 0; const seen = { overlap: 0, empty: 0, appended: 0 };
  await forAll(d => d.list(conditionCase, 8, 12), async cases => {
    const src = [f.writer.user('规矩').event_id];
    const made = cases.map(c => { const tag = `t${n++};`; return { ...c, tag, text: `${tag}能吃香菜${c.inText.map(x => `,${x}`).join('')}` }; });
    expect(await f.run(made.map(c => add(c.text, src, { condition: c.condition })))).toMatchObject({ status: 'ok', actions: { add: made.length } });
    for (const c of made) {
      const got = f.items().find(i => i.text.startsWith(c.tag))?.text ?? '';
      expect(got.startsWith(c.text)).toBe(true);
      const clauses = c.condition === null ? [] : c.clauses;
      for (const clause of CLAUSE) expect(count(got, clause), `${got} / ${clause}`).toBe(c.inText.includes(clause) || clauses.includes(clause) ? 1 : 0);
      if (clauses.every(x => c.inText.includes(x))) { expect(got).toBe(c.text); seen.empty++; } else seen.appended++;
      if (clauses.some(x => c.inText.includes(x)) && clauses.some(x => !c.inText.includes(x))) seen.overlap++;
    }
  }, { runs: 2 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(3);
});

test('条件里同一个子句写两遍也只追加一次（反例：条件「生的不行，生的不行」）', async () => {
  const f = setup(); const src = [f.writer.user('规矩').event_id];
  await f.run([add('能吃香菜', src, { condition: '生的不行，生的不行' })]);
  expect(count(f.items()[0]?.text ?? '', '生的不行')).toBe(1);
});
