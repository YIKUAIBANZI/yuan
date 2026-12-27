import { EditorState, type StateCommand } from '@codemirror/state';
import { expect, it } from 'vitest';
import { active, backspace, deleteForward, deleteToStart, emphasis, enter, heading, indent, list, settle, snug, splitHead, tidy, type DocMode } from '../src/doc-edit.ts';

/** | 是光标，两个就是选中的头尾。 */
function open(marked: string) {
  const at = marked.indexOf('|'); const end = marked.lastIndexOf('|');
  return EditorState.create({ doc: marked.replaceAll('|', ''), selection: { anchor: at, head: end > at ? end - 1 : at } });
}
function shown(state: EditorState) {
  const { from, to } = state.selection.main; const text = state.doc.toString();
  return from === to ? `${text.slice(0, from)}|${text.slice(from)}` : `${text.slice(0, from)}|${text.slice(from, to)}|${text.slice(to)}`;
}
function run(command: StateCommand, marked: string) {
  let state = open(marked);
  const took = command({ state, dispatch: tr => { state = tr.state; } });
  return took ? shown(state) : null;
}
const tail = ' <!-- m:01A src:evt-1 at:2026-12-01 by:yuan -->';

it('记忆：条目中间回车拆成两条，编号留在前半条', () => {
  expect(run(enter('memory'), `- [stated] 前半|后半${tail}`)).toBe(`- [stated] 前半${tail}\n- |后半`);
});
it('记忆：条目末尾回车起一条新的，原来那条一个字不动', () => {
  expect(run(enter('memory'), `- [stated] 一条|${tail}\n- 下一条`)).toBe(`- [stated] 一条${tail}\n- |\n- 下一条`);
});
it('记忆：条目开头回车在上面插一条，编号还跟着原来那条', () => {
  expect(run(enter('memory'), `- [stated] |一条${tail}`)).toBe(`- |\n- [stated] 一条${tail}`);
});
it('记忆：分组标题后回车接着写条目', () => {
  expect(run(enter('memory'), '## 作息|')).toBe('## 作息\n- |');
  expect(run(enter('memory'), '- 甲\n|')).toBe('- 甲\n- |');
});
it('记忆：条目开头退格并到上一条，上一条的编号还在行尾', () => {
  expect(run(backspace('memory'), `- [stated] 上${tail}\n- |下`)).toBe(`- [stated] 上|下${tail}`);
  expect(run(deleteForward('memory'), `- 上|\n- [stated] 下${tail}`)).toBe('- 上|下');
});
it('记忆：空的一条退格就整行去掉；条目不会并进标题', () => {
  expect(run(backspace('memory'), '- 上\n- |\n- 下')).toBe('- 上|\n- 下');
  expect(run(backspace('memory'), '## 作息\n- |七点起')).toBe('## 作息\n- |七点起');
});
it('记忆：退格跨过被顶掉的旧条目，那一行原样留着', () => {
  const gone = '- [superseded→01B] 旧的 <!-- m:01C -->';
  expect(run(backspace('memory'), `- 上\n${gone}\n- |下`)).toBe(`- 上|下\n${gone}`);
});
it('三击选进来的换行不算：删掉这一条，下一条不动', () => {
  const doc = open(`- [stated] |这条${tail}\n|- 下一条`);
  const { from, to } = snug(doc.doc, 'memory', doc.selection.main.from, doc.selection.main.to);
  expect(doc.sliceDoc(from, to)).toBe('这条');
  expect(run(backspace('memory'), `|- [stated] 这条${tail}\n|- 下一条`)).toBe(`- [stated] |${tail}\n- 下一条`);
});
it('光标落进藏着的记号就挪到正文的头尾', () => {
  const { doc } = open(`- [stated] 一条${tail}|`);
  expect(settle(doc, 'memory', 3)).toBe('- [stated] '.length);
  expect(settle(doc, 'memory', doc.length)).toBe('- [stated] 一条'.length);
});

it('文档：编号回车往下数，后面的跟着改；空着的一条再回车就不列了', () => {
  expect(run(enter('doc'), '1. 甲|\n2. 乙')).toBe('1. 甲\n2. |\n3. 乙');
  expect(run(enter('doc'), '- 甲\n- |')).toBe('- 甲\n|');
});
it('文档：标题、条目开头退格先变回普通一行；⌘⌫ 删到正文开头，记号留着', () => {
  expect(run(backspace('doc'), '## |标题')).toBe('|标题');
  expect(run(deleteToStart('doc'), '- 甲乙|丙')).toBe('- |丙');
});
it('文档：Tab 缩进列表，不在列表里不接', () => {
  expect(run(indent(1), '- 甲|')).toBe('  - 甲|');
  expect(run(indent(1), '甲|')).toBeNull();
});
it('加粗：选中的包起来，再点一次去掉；选好几条时每条各包各的', () => {
  expect(run(emphasis('doc', 'strong'), '先|结论|后')).toBe('先**|结论|**后');
  expect(run(emphasis('doc', 'strong'), '先**|结论|**后')).toBe('先|结论|后');
  expect(run(emphasis('memory', 'strong'), `- |甲${tail}\n- 乙|`)).toBe(`- **|甲**${tail}\n- **乙|**`);
});
it('贴着粗体退格删的是看得见的字；删空了记号一起去掉', () => {
  expect(run(backspace('doc'), '**粗体**|')).toBe('**粗**|');
  expect(run(backspace('doc'), '前**粗**|后')).toBe('前|后');
});
it('标题、条目来回切，切掉就是普通一行；记忆里切掉标题变回条目', () => {
  expect(run(heading('doc', 2), '- 甲|')).toBe('## 甲|');
  expect(run(heading('doc', 2), '## 甲|')).toBe('甲|');
  expect(run(list('doc', true), '|甲\n乙|')).toBe('1. |甲\n2. 乙|');
  expect(run(heading('memory', 2), '## 甲|')).toBe('- 甲|');
});
it('工具栏跟着光标亮', () => {
  expect(active(open('## **甲|乙**'), 'doc')).toEqual({ strong: true, em: false, level: 2, ul: false, ol: false });
  expect(active(open('1. 甲|'), 'doc')).toMatchObject({ strong: false, level: 0, ol: true });
});

it('记忆文件开头的信息和大标题不进编辑器，拼回去一字不差', () => {
  const text = '---\nupdated: 1\n---\n# Banz 档案\n\n## 作息\n- 七点起\n';
  const [head, body] = splitHead(text, 'memory');
  expect(body).toBe('## 作息\n- 七点起\n');
  expect(head + body).toBe(text);
  expect(splitHead(text, 'doc')).toEqual(['', text]);
});
it('离手收拾：空条目、只剩编号的去掉，裸写的一行补成条目；原来就在文件里的不动', () => {
  const tidied = (now: string, before: string, mode: DocMode = 'memory') => {
    const state = EditorState.create({ doc: now });
    return state.update({ changes: tidy(state.doc, splitHead(before, mode)[1]) }).state.doc.toString();
  };
  expect(tidied(`## 作息\n- \n- 甲\n- [stated] ${tail.trim()}\n直接写的`, '## 作息\n- 甲')).toBe('## 作息\n- 甲\n- 直接写的');
  expect(tidied('原来就这么写的\n- 甲', '原来就这么写的')).toBe('原来就这么写的\n- 甲');
});
