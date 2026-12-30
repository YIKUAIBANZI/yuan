import { afterEach, expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../../src/agent/brain/claude.ts';
import { SessionStore } from '../../src/agent/brain/cli.ts';
import type { BrainProvider } from '../../src/agent/brain/types.ts';
import { brainRig, toolOf } from './brain-rig.ts';
import { forAll, type Draw } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function claude() {
  const rig = brainRig(); const brain = new ClaudeCodeBrain(rig.options);
  cleanups.push(rig.dispose, () => brain.close());
  return { ...rig, brain, store: new SessionStore(rig.ledger.db, 'claude') };
}
const POOL = ['bash', 'mcp__a__x', 'mcp__a__y', 'mcp__b__x'];
type Step = { names: string[]; description: string };
const step = (d: Draw): Step => ({ names: ['echo', ...POOL.filter(() => d.int(0, 3) === 0)], description: d.pick(['回声', '回声·手上 3 件']) });
type Seen = { pid: string; session: string | undefined };
/** 三家 CLI 同一条律：名单变了换进程接回原会话，名单没变（哪怕说明改了）接着用。 */
async function sameList(open: () => { brain: BrainProvider; turn: (tools: ReturnType<typeof toolOf>[], n: number) => Promise<Seen> }) {
  let changed = 0; let same = 0;
  await forAll((d) => d.list(() => step(d), 3, 4), async (steps) => {
    const f = open(); let last: (Seen & { key: string }) | undefined;
    for (const [n, s] of steps.entries()) {
      const seen = await f.turn(s.names.map((x) => toolOf(x, x === 'echo' ? s.description : x)), n + 1);
      const key = [...s.names].sort().join();
      if (last) {
        expect(seen.session).toBe(last.session);
        if (key === last.key) { expect(seen.pid).toBe(last.pid); same++; } else { expect(seen.pid).not.toBe(last.pid); changed++; }
      }
      last = { ...seen, key };
    }
    await f.brain.close();
  }, { runs: 2 });
  expect(changed).toBeGreaterThan(1);
  expect(same).toBeGreaterThan(0);
}
const later = (n: number) => ({ history: Array.from({ length: n - 1 }, (_, i) => ({ id: `u${i + 1}`, role: 'user' as const, text: '旧话', at: i + 1, seq: i + 1, turnId: `t${i + 1}` })) });

it('Claude：进程手里的工具名单总是这一轮的，换名单接回原会话', async () => {
  await sameList(() => {
    const f = claude();
    return { brain: f.brain, turn: async (tools, n) => {
      const r = await f.brain.startTurn(f.input({ mode: 'info' }, { tools, ...later(n) })).done;
      const info = JSON.parse(r.text) as { pid: number; resume: string | null; tools: string[] };
      expect(info.tools.sort()).toEqual(tools.map((t) => t.name).sort());
      const session = f.store.get('web')?.session_id;
      if (n > 1 && info.resume) expect(info.resume).toBe(session);
      return { pid: String(info.pid), session };
    } };
  });
});

