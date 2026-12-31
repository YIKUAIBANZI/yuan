// yuan chat 换对话：历史摆几句、说到一半的接不接得上、别处的字进不进来。
import { afterEach, describe, expect, it } from 'vitest';
import { ago, fakeCore, said, startChat } from './chat-fake.ts';
import { waitFor } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function boot() {
  const core = await fakeCore();
  return { core, ...await startChat(core, cleanups) };
}
const times = (text: string, part: string) => text.split(part).length - 1;
const delta = (conv: string, offset: number, text: string) => ({ conv, turn_id: `turn-${conv}`, offset, text });
const busy = (turn_id: string) => ({ state: 'work' as const, doing: null, turn_id, tasks_running: 0 });

describe('换到一条对话', () => {
  it('头一回最多摆 4 句；再回来只摆新到的；没有新的就最后一句', async () => {
    const t = await boot();
    const history = [1, 2, 3, 4, 5, 6].map(i => said(`h${i}`, `第${i}句话`, ago(60 - i), i % 2 === 1));
    t.core.state.messages.b1 = history;
    const counts = () => [1, 2, 3, 4, 5, 6, 7, 8].map(i => times(t.screen(), `第${i}句话`));

    await t.go(3);
    await t.see('第6句话');
    expect(counts()).toEqual([0, 0, 1, 1, 1, 1, 0, 0]);

    await t.go(1);
    t.core.state.messages.b1 = [...history, said('h7', '第7句话', ago(0)), said('h8', '第8句话', ago(0))];
    await t.go(3);
    await t.see('第8句话');
    expect(counts()).toEqual([0, 0, 1, 1, 1, 1, 1, 1]);

    await t.go(1);
    await t.go(3);
    await waitFor(() => times(t.screen(), '第8句话') === 2);
    expect(counts()).toEqual([0, 0, 1, 1, 1, 1, 1, 2]);
  });

  it('对方正说到一半时切进来：前面的字补得上，后面的接着来，不重不漏', async () => {
    const t = await boot();
    t.core.state.status.b1 = busy('turn-b1');
    t.core.push('chat.delta', delta('b1', 0, '甲乙丙'));
    await t.settle();
    expect(t.screen()).not.toContain('甲乙丙');

    await t.go(3);
    await t.see('甲乙丙');
    t.core.push('chat.delta', delta('b1', 3, '丁戊己'));
    await t.see('丁戊己');
    expect(t.screen()).toContain('甲乙丙丁戊己');
    expect(times(t.screen(), '甲乙丙')).toBe(1);
  });

  it('历史还没读回来时又冒出的字，摆好以后有且只有一份', async () => {
    const t = await boot();
    t.core.state.status.b1 = busy('turn-b1');
    t.core.push('chat.delta', delta('b1', 0, '甲乙丙'));
    await t.settle();
    let release = () => {};
    t.core.state.hold = new Promise<void>((resolve) => { release = resolve; });
    await t.type('@3'); t.key('\r');
    t.core.push('chat.delta', delta('b1', 3, '丁戊己'));
    await t.settle();
    expect(t.screen()).not.toContain('丁戊己');
    release();
    await t.see('甲乙丙丁戊己');
    expect(times(t.screen(), '甲乙丙')).toBe(1);
    expect(times(t.screen(), '丁戊己')).toBe(1);
  });

  it('离开以后那条对话的字不混进来，元这边的字也不跑到别的对话里', async () => {
    const t = await boot();
    await t.go(3);
    t.core.push('chat.delta', delta('main', 0, '这是元那边说的'));
    await t.settle();
    expect(t.screen()).not.toContain('这是元那边说的');
    await t.go(5);
    t.core.push('chat.delta', delta('b1', 0, '设计那边接着说'));
    t.core.push('chat.done', { conv: 'b1', turn_id: 'turn-b1', event_id: 'late', ok: true, text: '设计那边说完了' });
    await t.settle();
    expect(t.screen()).not.toContain('设计那边');
  });
});
