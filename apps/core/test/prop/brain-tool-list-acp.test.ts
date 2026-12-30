import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { AcpBrain } from '../../src/agent/brain/acp.ts';
import { PiBrain } from '../../src/agent/brain/pi.ts';
import { SessionStore } from '../../src/agent/brain/cli.ts';
import type { BrainProvider, BrainTurnInput } from '../../src/agent/brain/types.ts';
import { brainRig, marked, toolOf } from './brain-rig.ts';
import { forAll, type Draw } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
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

const sibling = (name: string) => fileURLToPath(new URL(`../fakes/${name}`, import.meta.url));
it.each(['acp', 'pi'] as const)('%s：工具名单变了换进程接回原会话，只改说明不换', async (kind) => {
  await sameList(() => {
    const rig = brainRig(); cleanups.push(rig.dispose);
    const log = join(rig.dir, 'acp.jsonl');
    const brain = kind === 'acp'
      ? new AcpBrain({ ...rig.options, bin: [process.execPath], kind: 'claude', command: { command: process.execPath, args: [sibling('fake-acp-brain.mjs'), `--log=${log}`] } })
      : new PiBrain({ ...rig.options, bin: [process.execPath, sibling('fake-pi.mjs')] });
    cleanups.push(() => brain.close());
    const store = new SessionStore(rig.ledger.db, kind === 'acp' ? 'claude-acp' : 'pi');
    const read = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { pid?: number; method?: string; argv?: string[] });
    return { brain, turn: async (tools, n) => {
      const base: Partial<BrainTurnInput> = { tools, model: kind === 'acp' ? 'sonnet' : 'fake/fast', ...later(n) };
      const r = await brain.startTurn(rig.input({}, { ...base, pending: [{ id: `u${n}`, role: 'user', text: marked({}), at: n, seq: n }] })).done;
      expect(r.status).toBe('finished');
      const pid = kind === 'acp' ? read(log).findLast((l) => l.method === 'session/prompt')?.pid
        : read(join(rig.dir, 'brain', 'pi', 'web', 'fake-log.jsonl')).findLast((l) => l.argv)?.pid;
      return { pid: String(pid), session: store.get('web')?.session_id };
    } };
  });
});
