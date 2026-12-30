import { afterEach, expect, it } from 'vitest';
import { CodexBrain } from '../../src/agent/brain/codex.ts';
import type { BrainTurnInput } from '../../src/agent/brain/types.ts';
import { brainRig, FAKE_CODEX, toolOf } from './brain-rig.ts';
import { forAll, type Draw } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function codex() {
  const rig = brainRig(FAKE_CODEX); cleanups.push(rig.dispose);
  const open = () => { const b = new CodexBrain(rig.options); cleanups.push(() => b.close()); return b; };
  return { ...rig, open };
}
type Log = { method: 'thread/start' | 'thread/resume' | 'turn'; names: string[] | null };

// 只给三份名单抽，「没变」才抽得到。
const SETS = [['echo'], ['echo', 'jot'], ['recall', 'echo', 'jot']];
type Step = { names: string[]; restart: boolean };
const step = (d: Draw): Step => ({ names: d.pick(SETS), restart: d.bool() });
it('工具名单变了开新线程带上新名单，没变就留在原线程', async () => {
  let changed = 0; let resumed = 0; let kept = 0;
  const f = codex(); let round = 0;
  await forAll((d) => d.list(() => step(d), 3, 5), async (steps) => {
    // 一个例子一条旁聊，账本只建一次。
    const channel = `conv-${round++}` as BrainTurnInput['channel']; let brain = f.open(); let last: string | undefined;
    for (const [i, s] of steps.entries()) {
      if (s.restart && i) { await brain.close(); brain = f.open(); }
      const before = f.logs<Log>().length;
      const history = Array.from({ length: i }, (_, k) => ({ id: `u${k + 1}`, role: 'user' as const, text: '旧话', at: k + 1, seq: k + 1, turnId: `t${k + 1}` }));
      expect((await brain.startTurn(f.input({}, { channel, tools: s.names.map((n) => toolOf(n)), history })).done).status).toBe('finished');
      const opened = f.logs<Log>().slice(before).filter((l) => l.method !== 'turn');
      const key = [...s.names].sort().join();
      if (key !== last) {
        expect(opened.map((o) => o.method)).toEqual(['thread/start']);
        expect([...opened[0]?.names ?? []].sort().join()).toBe(key);
        if (i) changed++;
      } else if (s.restart) { expect(opened.map((o) => o.method)).toEqual(['thread/resume']); resumed++; }
      else { expect(opened).toEqual([]); kept++; }
      last = key;
    }
    await brain.close();
  }, { runs: 4 });
  expect(Math.min(changed, resumed, kept)).toBeGreaterThan(1);
});

const ODD = ['a', 'b', 'Z', '9', '.', '中', ' ', '·', 'а', ':', '/', '-', '_'];
/** 起一轮，让假 Codex 按它收到的名字逐个调一遍。 */
async function callAll(f: ReturnType<typeof codex>, brain: CodexBrain, names: string[]) {
  const reached: string[] = [];
  const tools = names.map((name) => ({ ...toolOf(name), execute: async () => { reached.push(name); return { content: [], details: {} }; } }));
  const before = f.logs<Log>().length;
  const r = await brain.startTurn(f.input({ call: true }, { tools })).done;
  expect(r.status).toBe('finished');
  return { sent: f.logs<Log>().slice(before).findLast((l) => l.method === 'turn')?.names ?? [], reached };
}

it('发给 Codex 的工具名都合法、不占保留前缀、两两不同，调用回到原工具', async () => {
  const f = codex(); const brain = f.open(); let odd = 0;
  // 每个名字带自己的序号：换字符之后也不会撞，撞名下一条专查。
  await forAll((d) => d.list(() => ({ mcp: d.bool(), server: d.text(ODD, 4), tool: d.text(ODD, 6) }), 1, 5)
    .map((n, i) => n.mcp ? `mcp__s${n.server}__${n.tool}${i}` : `own_${i}`), async (names) => {
    const { sent, reached } = await callAll(f, brain, names);
    expect(sent).toHaveLength(names.length);
    for (const name of sent) { expect(name).toMatch(/^[a-zA-Z0-9_-]+$/); expect(name.startsWith('mcp__')).toBe(false); }
    expect(new Set(sent).size).toBe(names.length);
    // 外接的按服务分组，排在自带的后面。
    expect([...reached].sort()).toEqual([...names].sort());
    if (names.some((n) => n.startsWith('mcp__') && /[^\w-]/.test(n))) odd++;
  }, { runs: 12 });
  expect(odd).toBeGreaterThan(3);
});

it('mcp__a__x.y 和 mcp__a__x_y 发给 Codex 是两个名字，各调各的', async () => {
  const f = codex(); const brain = f.open();
  const { sent, reached } = await callAll(f, brain, ['mcp__a__x.y', 'mcp__a__x_y', 'mcp__a__x y', 'mcp__a__x_y_2']);
  // 本来就合规的名字不动，要改的给它们让。
  expect(sent).toEqual(['ext__a__x_y_4', 'ext__a__x_y', 'ext__a__x_y_3', 'ext__a__x_y_2']);
  expect(reached).toEqual(['mcp__a__x.y', 'mcp__a__x_y', 'mcp__a__x y', 'mcp__a__x_y_2']);
});
