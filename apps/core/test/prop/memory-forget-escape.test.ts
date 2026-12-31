import { expect, test, vi } from 'vitest';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { computeForgetScope } from '../../src/memory/forget.ts';
import { forAll } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const PLAIN = ['a', 'B', '7', '中', '文', ' ', '/', ':', '-', '.'];
const ESCAPED = ['"', '\\', '\t', '\u0001'];

function rig() {
  const f = forgetRig(); let n = 0;
  /** 每个例子用没出现过的词头，只看自己这一句。 */
  const selected = (middle: string) => {
    const term = `k${n++}q${middle}z`;
    const u = f.heard(`前面 ${term} 后面`);
    f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('a','message',?,?)").run(JSON.stringify({ text: term }), u.recorded_at);
    const scope = computeForgetScope(f.dataDir, f.ledger, [term], null);
    return { term, line: scope.archive_lines.some(l => l.event_id === u.event_id), column: scope.ledger_rows.some(r => r.table === 'worker_events') };
  };
  return { ...f, selected };
}

test('不含需要转义字符的关键词，流水和账本 JSON 列都选得中', async () => {
  const f = rig(); let runs = 0;
  await forAll(d => d.text(PLAIN, 6), middle => { runs++; expect(f.selected(middle)).toMatchObject({ line: true, column: true }); }, { runs: 12 });
  expect(runs).toBe(12);
});

test('带引号或反斜线的关键词，说过它的流水行也选得中', async () => {
  const f = rig();
  await forAll(d => d.text([...PLAIN, ...ESCAPED], 6), middle => { expect(f.selected(middle).line, '流水行没进范围').toBe(true); }, { runs: 12 });
});

test('带引号或反斜线的关键词，账本 JSON 列里的也选得中', async () => {
  const f = rig();
  await forAll(d => d.text([...PLAIN, ...ESCAPED], 6), middle => { expect(f.selected(middle).column, '账本 JSON 列没进范围').toBe(true); }, { runs: 12 });
});

test('忘掉一个带引号的词以后，流水里读不到它了', () => {
  const f = forgetRig(); f.heard('他总说"算了"这两个字');
  f.forget(['说"算了"']);
  expect(readArchiveLines(f.dataDir).map(e => e.text).join('\n')).not.toContain('说"算了"');
});
