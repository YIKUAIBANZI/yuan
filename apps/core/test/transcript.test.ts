import { expect, it } from 'vitest';
import { taskTranscript, type WorkerEvent } from '@yuan/shared';

let n = 0;
const ev = (kind: string, payload: unknown, assignment = 'a1'): WorkerEvent => ({ id: ++n, assignment_id: assignment, kind, payload: JSON.stringify(payload), at: `t${n}` });
const say = (text: string, assignment?: string) => ev('message_chunk', { content: { text } }, assignment);
const call = (title: string, toolCallId?: string) => ev('tool_call', { title, toolCallId });
const texts = (entries: ReturnType<typeof taskTranscript>) => entries.map(e => e.kind === 'said' ? e.text : e.steps.map(s => s.text));

it('工人连着说的话拼成一条，工具步骤合成一条', () => {
  const entries = taskTranscript([say('先看'), say('一下仓库'), call('Read a.ts'), call('Read b.ts'), say('改好了')]);
  expect(texts(entries)).toEqual(['先看一下仓库', ['Read a.ts', 'Read b.ts'], '改好了']);
});

it('同一次调用的后续更新只换标题，相邻同名折成 ×N', () => {
  const entries = taskTranscript([call('Run', 'c1'), ev('tool_result', { title: 'Run tests', toolCallId: 'c1' }), call('Read x'), call('Read x'), call('Read x')]);
  expect(texts(entries)).toEqual([['Run tests', 'Read x ×3']]);
});

it('被拒的动作写成「已拒绝：…（原因）」', () => {
  const entries = taskTranscript([ev('permission_denied', { request: { toolCall: { title: 'Write /outside' } }, reason: '路径越界或受保护' })]);
  expect(texts(entries)).toEqual([['已拒绝：Write /outside（路径越界或受保护）']]);
});

it('思考、计划不打断正在拼的话；没有标题的工具不算步骤', () => {
  const entries = taskTranscript([say('前半'), ev('thought_chunk', { content: { text: '想' } }), ev('plan', { entries: [] }), call(''), say('后半')]);
  expect(texts(entries)).toEqual(['前半后半']);
});

it('新的派次另起一条话', () => {
  const entries = taskTranscript([say('第一次', 'a1'), say('第二次', 'a2')]);
  expect(texts(entries)).toEqual(['第一次', '第二次']);
});

it('只有空白的话不出条目，也不隔开两串工具', () => {
  const entries = taskTranscript([call('Read a'), say('  \n'), call('Read b'), say('   ')]);
  expect(texts(entries)).toEqual([['Read a', 'Read b']]);
});
