import { expect, it } from 'vitest';
import { choices, streamingChoices } from '@yuan/shared/choices';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';

const OPTIONS = ['好', '先不做', '收下', '放弃', '用 a[0] 那个', '这一项写得很长很长，长到远远超过二十四个字也还是要能点的那种答案', 'A / B', '改到周三，下午'] as const;
const PROSE = ['要我接着做吗？', '参考来源：[官网](https://a.example/x)', '顺便说一句，日程已经改好。', '1. 第一步\n2. 第二步', '引用 [1](https://a.example) 里的说法。'] as const;
const CODE = ['```\n[[不是按钮]]\n```', '```js\nconst a = x[[0]];\n\n[[也不是]]\n```', '~~~\n[[同上]]\n~~~', '行内的 `[[原样]]` 写法。'] as const;

type Block = { kind: 'prose' | 'code'; text: string } | { kind: 'options'; lines: string[]; options: string[] };
function optionBlock(d: Draw): Block {
  const options: string[] = []; const lines: string[] = [];
  const bold = d.bool();
  for (let i = d.int(1, 3); i > 0; i--) {
    const picked = d.list(() => d.pick(OPTIONS), 1, 3);
    options.push(...picked);
    const mark = d.pick(['', '- ', '* ', '1. ', '2) ', 'A. ', '• ']);
    const joined = picked.map(o => bold ? `**[[${o}]]**` : `[[${o}]]`).join(d.pick(['', ' ', ' / ', '、', ' 或 ']));
    lines.push(mark + joined);
  }
  return { kind: 'options', lines, options };
}
const block = (d: Draw): Block => {
  const kind = d.pick(['prose', 'code', 'options', 'options'] as const);
  return kind === 'options' ? optionBlock(d) : { kind, text: d.pick(kind === 'prose' ? PROSE : CODE) };
};
const source = (b: Block) => b.kind === 'options' ? b.lines.join('\n') : b.text;
/** 去掉代码（没合上的围栏到末尾都算代码）后剩下的字。 */
function outsideCode(text: string): string {
  const out: string[] = []; let fence = '';
  for (const line of text.split('\n')) {
    const open = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (fence) { if (line.trimStart().startsWith(fence)) fence = ''; }
    else if (open) fence = open;
    else out.push(line.replace(/`[^`]*`/g, ''));
  }
  return out.join('\n');
}
/** 最后一组：中间只隔空行的选项段算一组。 */
function lastGroup(blocks: Block[]): string[] {
  let group: string[] = []; let open = false;
  for (const b of blocks) {
    if (b.kind !== 'options') { open = false; continue; }
    if (!open) group = [];
    group.push(...b.options); open = true;
  }
  return group;
}

it('单独成段的答案不论几个、前后接什么都成按钮，正文里不再有它', async () => {
  let single = 0; let followed = 0; let fenced = 0;
  await forAll(d => d.list(() => block(d), 1, 5), blocks => {
    const got = choices(blocks.map(source).join('\n\n'));
    const want = lastGroup(blocks);
    expect(got.options).toEqual(want);
    expect(outsideCode(got.text)).not.toMatch(/\[\[|\]\]/);
    for (const b of blocks) if (b.kind !== 'options') expect(got.text).toContain(b.text);
    const at = blocks.findLastIndex(b => b.kind === 'options');
    if (want.length === 1) single++;
    if (at >= 0 && at < blocks.length - 1) followed++;
    if (at >= 0 && blocks.some(b => b.kind === 'code')) fenced++;
  }, { runs: 500 });
  expect(single).toBeGreaterThan(30);
  expect(followed).toBeGreaterThan(100);
  expect(fenced).toBeGreaterThan(100);
});

it('回复流到任意一个字，代码之外都看不到双方括号', async () => {
  let cut = 0;
  const inline = ['问你 [[好]] 还是 [[不]]？', '选 [[好]] 吧', '接着呢？ [[继续]] [[先停]]'] as const;
  await forAll(d => d.list(() => d.bool() ? source(block(d)) : d.pick(inline), 1, 4).join(d.pick(['\n', '\n\n'])), full => {
    for (let n = 0; n <= full.length; n++) {
      const prefix = full.slice(0, n);
      if (/\[\[(?![^\n]*\]\])[^\n]*$/.test(prefix)) cut++;
      const seen = streamingChoices(prefix);
      // 半截的行内代码还没合上，里面的字不算露。
      expect(outsideCode(seen).replace(/`[^`\n]*$/gm, ''), prefix).not.toContain('[[');
    }
  }, { runs: 200 });
  expect(cut).toBeGreaterThan(500);
});
