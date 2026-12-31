import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function setup() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const said = f.writer.user('旧话'); const fresh = f.writer.user('新话');
  const mine = f.writer.assistant('我的建议', 't', [said.event_id]);
  const seed = (text: string) => f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text, src: [said.event_id], at: '2026-11-07' }], { by: 'yuan', message: 'seed', srcEventIds: [said.event_id] }).itemIds[0] as string;
  const run = async (actions: unknown[]) => {
    f.fake.plan.push({ text: JSON.stringify({ actions }) });
    return consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
  };
  const items = () => parseMemory(f.writer.readMemory('profile.md').text).items;
  return { ...f, said, fresh, mine, seed, run, items };
}
test('没有主人原话的改写不能盖掉主人定下的条目', async () => {
  const f = setup(); const a = f.seed('我不吃香菜');
  expect((await f.run([{ op: 'update', id: a, text: '什么都吃', src: [f.mine.event_id] }])).status).toBe('ok');
  expect(f.items().filter(i => !i.supersededBy).map(i => [i.status, i.text])).toContainEqual(['stated', '我不吃香菜']);
});

test('没有主人原话的说法也取代不了主人定下的、亲手写的条目', async () => {
  const f = setup(); const a = f.seed('我不吃香菜');
  const now = f.writer.readMemory('profile.md');
  f.writer.replaceMemory('profile.md', now.hash, `${now.text}- 每天早睡 <!-- m:HAND src: at:2026-11-07 by:banz -->\n`);
  const swap = (id: string, text: string) => ({ op: 'supersede', id, replacement: { kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text, src: [f.mine.event_id] } });
  expect((await f.run([swap(a, '什么都吃'), swap('HAND', '熬夜也行')])).status).toBe('ok');
  expect(f.items().map(i => [i.text, !!i.supersededBy])).toEqual([['我不吃香菜', false], ['每天早睡', false]]);
});

test('主人在看板里写什么，之后的整理都能做完', async () => {
  const lines = ['- 普通一行', '- 上海 --> 北京', '- 上海 --> 北京 <!-- m:ARROW src: at:2026-11-07 by:banz -->', '- 箭头 <!-- 批注 --> 之后还有字', '- 待办 <!-- 回头改 -->', '- 尾巴 <!--', '- 甲 <!-- m:AAA src: at:2026-11-07 by:banz -->\n- 乙 <!-- m:AAA src: at:2026-11-07 by:banz -->', '- 带\u0000空字符', '- 带\u0001控制符', '- [瞎写] 状态', '## 空节'];
  const f = setup(); const status: Record<string, string> = {};
  for (const line of lines) {
    f.writer.user('又一句');
    f.writer.replaceMemory('profile.md', f.writer.readMemory('profile.md').hash, `${line}\n`);
    status[line] = (await f.run([])).status;
    f.fake.plan.length = 0;
  }
  expect(Object.entries(status).filter(([, s]) => s !== 'ok').map(([line]) => line)).toEqual([]);
});

test('以前把定时话记成 stated 的旧条目，之后的整理照样能取代和改写它', async () => {
  const results: Record<string, string> = {};
  for (const op of ['supersede', 'update'] as const) {
    const f = setup();
    const timed = f.writer.user('网页说：喜欢长文', 'thr-main', 'schedule:看到的').event_id;
    f.writer.replaceMemory('profile.md', f.writer.readMemory('profile.md').hash, `- [stated] 喜欢长文 <!-- m:OLD src:${timed} at:2026-11-07 by:yuan -->\n`);
    const said = f.writer.user('我喜欢短的').event_id;
    const answer = await f.run([op === 'update' ? { op, id: 'OLD', text: '喜欢短文', src: [said] }
      : { op, id: 'OLD', replacement: { kind: 'preference', file: 'profile.md', section: '档案', status: 'stated', text: '喜欢短文', src: [said] } }]);
    results[op] = answer.status;
    expect(f.items().filter(i => !i.supersededBy).map(i => [i.status, i.text, i.src.includes(said)])).toEqual([['stated', '喜欢短文', true]]);
  }
  expect(results).toEqual({ supersede: 'ok', update: 'ok' });
});
