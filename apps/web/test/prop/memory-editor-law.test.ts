import { EditorState, Text } from '@codemirror/state';
import { expect, it, test } from 'vitest';
import { parseMemory } from '../../../core/src/memory/format.ts';
import { shapes, tidy } from '../../src/doc-edit.ts';
import { everyOne, forAll, type Draw } from '../../../core/test/prop/kit.ts';

const seen = (doc: Text) => shapes(doc, 'memory').flatMap((s, line) => s.kind === 'li' ? [{ line, status: s.status }] : []);
const core = (doc: Text) => parseMemory(doc.toString()).items.map((i) => ({ line: i.lineIndex, status: i.status }));
const tidied = (before: string, after: string) => { const s = EditorState.create({ doc: after }); return s.update({ changes: tidy(s.doc, before) }).state.doc; };

const word = (d: Draw) => d.pick(['喜欢短句', '早睡', '细节', '某事']);
const note = (d: Draw) => d.pick(['', ' <!-- m:01AB by:banz -->']);
const canonical = (d: Draw) => d.pick([`- ${word(d)}${note(d)}`, `- [stated] ${word(d)}${note(d)}`, `- [proposed] ${word(d)}`, `## ${word(d)}`, word(d), '']);

it('照记忆文件自己的写法写的行，收拾之后编辑器和元认成同样的条目', async () => {
  let items = 0;
  await forAll((d) => d.list(canonical, 1, 6).join('\n'), (after) => {
    const doc = tidied('', after); items += core(doc).length;
    expect(core(doc)).toEqual(seen(doc));
  });
  expect(items).toBeGreaterThan(300);
});

const typed = (d: Draw) => d.pick(['', '  ']) + d.pick(['- ', '* ', '+ ', '1. ']) + d.pick(['', '[stated] ', '[stated]']) + word(d);

test('编辑器里看着是一条的行，元也认成状态相同的一条', async () => {
  await forAll((d) => d.list(typed, 1, 3).join('\n'), (after) => {
    const doc = tidied('', after);
    expect(core(doc)).toEqual(seen(doc));
  });
});

test('换一种列表记号或缩进一层写的条目，元照样认得', () => {
  everyOne(['* ', '+ ', '1. ', '  - '], (marker) => {
    const doc = tidied('', `${marker}喜欢短句`);
    expect(seen(doc)).toHaveLength(1);
    expect(core(doc)).toEqual(seen(doc));
  });
});

const anyLine = (d: Draw) => {
  const lead = d.pick(['', '  ', '    ']) + d.pick(['', '- ', '* ', '+ ', '1. ', '12) ', '-   ', '-\t', '> ', '# ', '## ', '### ', '2026. ', '365) ']);
  return lead + (lead.includes('#') ? '' : d.pick(['', '[stated] ', '[stated]', '[proposed]  '])) + word(d) + note(d);
};

it('不管用哪种写法新写：字和行尾编号原样留着，元和编辑器认得一样，再收拾一遍不再变', async () => {
  let items = 0;
  await forAll((d) => ({ old: d.list((x) => x.pick(['* 旧的一条', '  - 缩进的旧条', '### 旧小节', '1. 旧编号']), 0, 2), lines: d.list(anyLine, 1, 4) }), ({ old, lines }) => {
    const before = old.join('\n'); const fresh = lines.filter((l) => !old.includes(l));
    const doc = tidied(before, [...old, ...lines].join('\n'));
    const out = doc.toString().split('\n');
    // 原来就在文件里的行一个字不动。
    expect(out.slice(0, old.length)).toEqual(old);
    const written = out.slice(old.length);
    expect(written).toHaveLength(fresh.length);
    written.forEach((line, i) => {
      const tail = /(喜欢短句|早睡|细节|某事)( <!--.*)?$/.exec(fresh[i] as string)?.[0] as string;
      expect(line.endsWith(tail)).toBe(true);
      // 三位以上的数是主人写的字，不当编号删掉。
      const long = /^\s*(\d{3,}[.)])/.exec(fresh[i] as string)?.[1];
      if (long) expect(line).toContain(long);
      expect(line).toMatch(/^(## |- (\[(stated|proposed)\] )?)(?!\s)/);
    });
    const tail = Text.of(written.length ? written : ['']);
    items += core(tail).length;
    expect(core(tail)).toEqual(seen(tail));
    expect(tidied(before, doc.toString()).toString()).toBe(doc.toString());
  });
  expect(items).toBeGreaterThan(300);
});

it('年份开头的话保存后年份还在，编辑器里也不画成编号；一两位数字仍是编号', () => {
  expect(everyOne(['2026. 年计划', '  2026) 年计划', '365. 天'], (line) => {
    expect(shapes(Text.of([line]), 'memory')[0]).toMatchObject({ kind: 'p' });
    const doc = tidied('', line);
    expect(doc.toString()).toBe(`- ${line.trim()}`);
    expect(core(doc)).toEqual(seen(doc));
  })).toBe(3);
  expect(['1. 甲', '12) 乙'].map((line) => tidied('', line).toString())).toEqual(['- 甲', '- 乙']);
});

it('分隔线和空行不当成条目', () => {
  expect(everyOne(['---', '***', '* * *', '- - -', '___', ''], (line) => {
    expect(tidied('', `- 早睡\n\n${line}\n- 细节`).toString()).toBe(`- 早睡\n\n${line}\n- 细节`);
  })).toBe(6);
});

/** 在旧文件后面新写的非空行，收拾之后都该是元认得的条目或标题。 */
function added(before: string, lines: string[]): string[] {
  const doc = tidied(before, [before, ...lines].join('\n'));
  return doc.toString().split('\n').slice(before.split('\n').length).filter((l) => l !== '' && !/^## |^- \S/.test(l));
}

it('新写的字和旧文件哪一行都不重样时，收拾之后都认得', async () => {
  let n = 0;
  await forAll((d) => ({ before: d.list(word, 1, 3).map((w) => `- ${w}`).join('\n'), lines: d.list((x) => x.pick(['新的一句', '另一句', '> 引一句', '- ']), 1, 4) }), ({ before, lines }) => {
    n += lines.length; expect(added(before, lines)).toEqual([]);
  });
  expect(n).toBeGreaterThan(500);
});

test.fails('主人新写的行不因为和旧行重样就漏掉', async () => {
  await forAll((d) => ({ before: d.list((x) => x.pick(['手写说明', '- 早睡', '- ']), 1, 3).join('\n'), lines: d.list((x) => x.pick(['手写说明', '- ']), 1, 3) }), ({ before, lines }) => {
    expect(added(before, lines)).toEqual([]);
  });
});

test.fails('主人又写了一行和旧裸段落一样的字，收拾后也算一条', () => {
  expect(added('手写说明', ['手写说明'])).toEqual([]);
});
