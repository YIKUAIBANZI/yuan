import { expect, test, vi } from 'vitest';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { everyOne, forAll } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const STATES = ['stated', 'confirmed', 'proposed', 'clue', 'external'] as const;

function setup() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo(); let n = 0;
  const src = f.writer.user('原话').event_id;
  const meta = { by: 'yuan' as const, message: 'm', srcEventIds: [src] };
  const add = (status: typeof STATES[number], text: string) => {
    const file = `p${n++}.md`;
    const id = f.writer.editMemory(file, () => [{ type: 'add', section: '档案', status, text, src: [src], at: '2026-11-07' }], meta).itemIds[0];
    return { file, id, read: () => parseMemory(f.writer.readMemory(file).text).items.find(i => i.id === id) };
  };
  /** 一条没有状态的手写条目，再让元去改它的文字。 */
  const rewriteBare = (text: string) => {
    const file = `h${n++}.md`;
    f.writer.replaceMemory(file, f.writer.readMemory(file).hash, '- 手写 <!-- m:HAND src: at:2026-11-07 by:banz -->\n');
    f.writer.editMemory(file, () => [{ type: 'update', id: 'HAND', text, src: [src] }], meta);
    return parseMemory(f.writer.readMemory(file).text).items[0];
  };
  return { ...f, add, rewriteBare };
}

test('普通单行文字配任一状态，写进去什么读出来什么', () => {
  const f = setup(); const texts = ['喜欢茶', 'a [b] c', '上海 → 北京', '(条件：周末)', '尾[stated]'];
  expect(everyOne(STATES.map((status, i) => [status, texts[i] as string] as const), ([status, text]) => expect(f.add(status, text).read()).toMatchObject({ status, text }))).toBe(5);
});

test('无状态条目改成带状态词开头的文字，读出来不会多出状态', () => {
  const item = setup().rewriteBare('[stated] 我喜欢甲');
  expect(item).toMatchObject({ text: '[stated] 我喜欢甲' });
  expect(item?.status).toBeUndefined();
});

test('文字为空时状态还在，文字还是空', () => {
  const f = setup();
  expect(f.add('stated', '').read()).toMatchObject({ status: 'stated', text: '' });
});

test('文字尾部的空白读出来还在', () => {
  const f = setup();
  expect(f.add('stated', '喜欢茶  ').read()).toMatchObject({ text: '喜欢茶  ' });
});

test('带箭头和批注的文字照样读得回来，冒充行尾元数据的写不进去', async () => {
  const f = setup(); let accepted = 0; let refused = 0;
  const pieces = ['甲', ' ', '-->', '<!--', '<!', '->', ' m:', '<!-- m:X '];
  await forAll((d) => `首${d.text(pieces, 6)}尾`, (text) => {
    if (/<!--\s*m:/.test(text)) { refused++; expect(() => f.add('stated', text)).toThrow('单行'); expect(() => f.rewriteBare(text)).toThrow('单行'); return; }
    accepted++;
    expect(f.add('stated', text).read()).toMatchObject({ status: 'stated', text });
    expect(f.rewriteBare(text)).toMatchObject({ id: 'HAND', text });
  }, { runs: 40 });
  expect(Math.min(accepted, refused)).toBeGreaterThan(5);
}, 180_000);
