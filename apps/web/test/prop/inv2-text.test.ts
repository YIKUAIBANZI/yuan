import { Text } from '@codemirror/state';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, test } from 'vitest';
import { parseCommandInput, taskTranscript, type CommandsResponse, type WorkerEvent } from '@yuan/shared';
import { bubbles } from '@yuan/shared/bubbles';
import { choices } from '@yuan/shared/choices';
import { composeSubmission, inlineHighlightSegments } from '../../src/composer-commands.ts';
import { shapes } from '../../src/doc-edit.ts';
import { Markdown } from '../../src/markdown.tsx';
import { stepEntries } from '../../src/task-state.ts';
import { everyOne, forAll } from '../../../core/test/prop/kit.ts';

/** 带记号 t<行号> 的行里，渲染出来落在代码块里的、和编辑器当代码的。 */
function fenceViews(lines: string[]) {
  const tagged = lines.map((l, n) => l.replace('@', `t${n}x`));
  const html = renderToStaticMarkup(createElement(Markdown, { text: tagged.join('\n') }));
  const code = [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => (m[1] as string).replace(/<[^>]*>/g, '')).join('\n');
  const marks = shapes(Text.of(tagged), 'doc');
  const marked = lines.flatMap((l, n) => l.includes('@') ? [n] : []);
  return { marked: marked.length, rendered: marked.filter((n) => code.includes(`t${n}x`)), editor: marked.filter((n) => marks[n]?.kind === 'code') };
}

it('只用一种围栏、缩进不超过三格且没有列表时，编辑器和渲染认成代码的行相同', async () => {
  let inside = 0; let outside = 0;
  await forAll((d) => { const fence = d.pick(['```', '~~~']); return d.list(() => d.pick([fence, `  ${fence}`, '# @', '@', '']), 1, 9); }, (lines) => {
    const got = fenceViews(lines); inside += got.rendered.length; outside += got.marked - got.rendered.length;
    expect(got.editor).toEqual(got.rendered);
  });
  expect(inside).toBeGreaterThan(100); expect(outside).toBeGreaterThan(100);
});

it('两种围栏、列表、引用、各种缩进随便混，编辑器和渲染认成代码的行都相同', async () => {
  let inside = 0;
  const line = ['```', '~~~', '  ```', '    ```', '```js', '- @', '  - @', '1. @', '- ```', '> ```', '> @', '  @', '    @', '# @', '@', ''];
  await forAll((d) => d.list(() => d.pick(line), 1, 10), (lines) => {
    const got = fenceViews(lines); inside += got.rendered.length;
    expect(got.editor).toEqual(got.rendered);
  }, { runs: 1000 });
  expect(inside).toBeGreaterThan(500);
});

test('两种围栏混用时编辑器当代码的行和渲染出的代码块相同', () => {
  const got = fenceViews(['```', '~~~', '```', '# @']);
  expect(got.editor).toEqual(got.rendered);
});

test('列表项里开的围栏不会让编辑器把后面整篇当代码', () => {
  const got = fenceViews(['- @', '  ```', '# @']);
  expect(got.editor).toEqual(got.rendered);
});

test('缩进很深的收尾围栏在编辑器和渲染里算法相同', () => {
  const got = fenceViews(['```', '    ```', '# @']);
  expect(got.editor).toEqual(got.rendered);
});

type E = { kind: WorkerEvent['kind']; who: string; call?: string; title?: string; said?: string };
const events = (list: E[]): WorkerEvent[] => list.map((e, n) => ({ id: n + 1, assignment_id: e.who, kind: e.kind, at: '2026-12-29',
  payload: JSON.stringify(e.kind === 'message_chunk' ? { content: { text: e.said } } : e.kind === 'permission_denied' ? { request: { toolCall: { title: e.title } }, reason: '不让' } : { toolCallId: e.call, title: e.title }) }));
const both = (list: E[]) => ({
  detail: taskTranscript(events(list)).flatMap((x) => x.kind === 'tools' ? x.steps.map((s) => s.text) : []),
  board: stepEntries(events(list)).map((s) => s.text),
});

it('工具事件之间工人没说话时，任务详情和看板折出的步骤相同', async () => {
  let folded = 0; let renamed = 0;
  await forAll((d) => d.list((): E => {
    const kind = d.pick(['tool_call', 'tool_result', 'permission_denied', 'thought', 'message_chunk'] as const);
    const call = d.pick([undefined, '1', '2']); const title = d.pick([undefined, '读', '改']);
    // 说话只来自一个派工：两个派工各说一段空白是另一条反例。
    return { kind, who: kind === 'message_chunk' ? 'a' : d.pick(['a', 'b']), ...(call && { call }), ...(title && { title }), said: d.pick(['', ' ', '\n']) };
  }, 0, 12), (list) => {
    const got = both(list);
    if (got.board.some((t) => t.includes('×'))) folded++;
    if (got.board.length < list.filter((e) => e.title && e.kind.startsWith('tool')).length) renamed++;
    expect(got.detail).toEqual(got.board);
  }, { runs: 1500 });
  expect(folded).toBeGreaterThan(50); expect(renamed).toBeGreaterThan(100);
});

it('任务详情和看板对同一串事件折出的步骤相同，隔着工人的话也一样', () => {
  const got = both([{ kind: 'tool_call', who: 'a', call: '1', title: '读' }, { kind: 'message_chunk', who: 'a', said: '好' }, { kind: 'tool_call', who: 'a', call: '2', title: '读' }]);
  expect(got.detail).toEqual(got.board);
});

it('两个派工各说了一段空白，详情和看板折出的步骤仍相同', () => {
  const got = both([{ kind: 'tool_call', who: 'a', call: '1', title: '读' }, { kind: 'message_chunk', who: 'b', said: ' ' }, { kind: 'message_chunk', who: 'a', said: ' ' }, { kind: 'tool_call', who: 'a', call: '2', title: '读' }]);
  expect(got.detail).toEqual(got.board);
});

it('气泡的位置对得上原文且递增，只有围栏外的横线被切掉', async () => {
  let cuts = 0; let fenced = 0;
  await forAll((d) => d.list(() => {
    if (d.bool()) return { rule: false, lines: [d.pick(['', '  ', '甲', '  乙 ', '[[x]]', '- 项'])] };
    if (d.bool()) return { rule: true, lines: [d.pick(['---', '***', ' - - -', '___'])] };
    const fence = d.pick(['```', '~~~']); const other = fence === '```' ? '~~~' : '```';
    return { rule: false, fence, lines: [fence, ...d.list(() => d.pick(['---', '***', other, '[[x]]', '', 'a']), 0, 4), fence] };
  }, 0, 8), (parts) => {
    const text = parts.flatMap((p) => p.lines).join('\n');
    const got = bubbles(text);
    let last = -1;
    for (const b of got) { expect(text.slice(b.at, b.at + b.text.length)).toBe(b.text); expect(b.at).toBeGreaterThan(last); last = b.at; }
    const groups = parts.reduce<string[]>((out, p) => { if (p.rule) { cuts++; out.push(''); } else out[out.length - 1] += `${p.lines.join('\n')}\n`; return out; }, ['']);
    // 按构造算出的每一段，和气泡逐个对上，既没丢字也没在围栏里切开。
    expect(got.map((b) => b.text)).toEqual(groups.map((g) => g.trim()).filter(Boolean));
    for (const p of parts) if ('fence' in p) { fenced++; expect(choices(text).text).toContain(p.lines.slice(1).join('\n')); }
  }, { runs: 600 });
  expect(cuts).toBeGreaterThan(200); expect(fenced).toBeGreaterThan(200);
});

const catalog: CommandsResponse = {
  commands: [{ name: 'help', label: 'help', description: '', kind: 'action' }, { name: 'write', label: 'write', description: '', kind: 'skill' }, { name: 'write-more', label: 'write-more', description: '', kind: 'skill' }],
  participants: [{ id: 'claude', label: 'Claude Code', kind: 'worker', description: '', models: [{ id: 'opus-5', label: 'Opus', efforts: ['high'] }] }, { id: 'bot-1', label: '小记', kind: 'bot', description: '', models: [] }],
};
const pieces = ['@claude', '@Claude Code', '@CLAUDE', '@小记', '/write', '/WRITE-MORE', '/help', ' ', ' ', '\n', '好', 'opus-5', 'high', '`', '```', '/a/b', 'a@b.com'];

it('实体的偏移指着提交文本里的那个名字，彼此不叠，高亮分段拼回原稿', async () => {
  const seen = { command: 0, skill: 0, mention: 0, padded: 0 };
  await forAll((d) => d.pick(['', '', '', '/help ', ' \n/help ']) + d.text(pieces, 14), (draft) => {
    const sent = composeSubmission(draft, catalog);
    let end = 0;
    for (const e of sent.entities) {
      seen[e.type]++; if (draft !== draft.trim()) seen.padded++;
      const piece = sent.text.slice(e.offset, e.offset + e.length).toLowerCase();
      const names = e.type === 'mention' ? catalog.participants.filter((p) => p.id === e.target).flatMap((p) => [p.id, p.label]).map((n) => `@${n}`) : [`/${e.name}`];
      expect(names.some((n) => e.type === 'mention' ? piece.startsWith(n.toLowerCase()) : piece === n.toLowerCase()), piece).toBe(true);
      expect(e.offset).toBeGreaterThanOrEqual(end); end = e.offset + e.length;
      expect(end).toBeLessThanOrEqual(sent.text.length);
    }
    expect(inlineHighlightSegments(draft, catalog).map((s) => s.text).join('')).toBe(draft);
    const parsed = parseCommandInput(draft, catalog);
    if (!sent.entities.some((e) => e.type === 'command')) {
      let rest = ''; let at = 0;
      for (const e of sent.entities) { rest += sent.text.slice(at, e.offset); at = e.offset + e.length; }
      expect((rest + sent.text.slice(at)).replace(/\s/g, '')).toBe(parsed.body.replace(/\s/g, ''));
    }
  }, { runs: 2000 });
  expect(everyOne(Object.values(seen), (n) => { expect(n).toBeGreaterThan(100); })).toBe(4);
});
