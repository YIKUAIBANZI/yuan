import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keychainEntry, keychainModelKeys } from '../../src/secrets.ts';
import { forAll } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

// 内存钥匙串，绝不碰真的。hold 开着时，读到值之后扣住不返回，由测试决定谁先回来。
const mem = vi.hoisted(() => ({ items: new Map<string, string>(), finds: 0, hold: false, held: [] as (() => void)[] }));
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  const add = (input: string) => { const m = /-s (\S+) -a (\S+) -w "(.*)"/.exec(input); if (m) mem.items.set(`${m[1]}/${m[2]}`, m[3] as string); };
  const at = (args: string[]) => `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
  const execFile = Object.assign(() => { throw new Error('只走 promisify'); }, {
    [promisify.custom]: (_cmd: string, args: string[]) => {
      let input = '';
      const run = (async () => {
        await Promise.resolve();
        if (args[0] === '-i') { add(input); return { stdout: '' }; }
        if (args[0] === 'delete-generic-password') { mem.items.delete(at(args)); return { stdout: '' }; }
        mem.finds++;
        const value = mem.items.get(at(args));
        if (mem.hold) await new Promise<void>((r) => mem.held.push(r));
        if (value === undefined) throw Object.assign(new Error('没有这一条'), { code: 44 });
        return { stdout: `${value}\n` };
      })();
      return Object.assign(run, { child: { stdin: { end: (s: string) => { input = s; } } } });
    },
  });
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdin: { end(input: string) { add(input); setImmediate(() => child.emit('close', 0)); } } });
    return child;
  };
  return { ...actual, execFile, spawn };
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const ids = ['a', 'b'] as const;
let round = 0;
const fresh = () => { round++; mem.items.clear(); mem.finds = 0; mem.hold = false; mem.held.length = 0; return (id: string) => `r${round}${id}`; };

it.skipIf(platform.info.os === 'windows')('任意读写删和走时里，读到的是钥匙串现值或一分钟内读过的旧值，且这一分钟内不再问钥匙串', async () => {
  const seen = { stale: 0, cached: 0, changed: 0 };
  await forAll((d) => d.list((x) => ({ op: x.pick(['get', 'get', 'get', 'set', 'delete', 'outside', 'wait']), id: x.pick(ids), v: x.pick(['1', '2', '3']), ms: x.pick([1000, 30_000, 59_999, 60_000, 90_000]) }), 0, 20), async (ops) => {
    const name = fresh();
    const keys = keychainModelKeys({ env: {} });
    const read = new Map<string, { at: number; value: string }>();
    for (const o of ops) {
      const id = name(o.id); const item = `yuan/model-${id}`;
      if (o.op === 'wait') vi.setSystemTime(Date.now() + o.ms);
      else if (o.op === 'set') { await keys.set(id, `k${o.v}`); read.set(id, { at: Date.now(), value: `k${o.v}` }); seen.changed++; }
      else if (o.op === 'delete') { await keys.delete(id); read.delete(id); seen.changed++; }
      else if (o.op === 'outside') mem.items.set(item, `k${o.v}`);
      else {
        const known = read.get(id); const recent = known && Date.now() - known.at < 60_000;
        const finds = mem.finds;
        const got = await keys.get(id);
        if (recent) { expect(got).toBe(known.value); expect(mem.finds).toBe(finds); seen.cached++; if (got !== mem.items.get(item)) seen.stale++; }
        else { expect(got).toBe(mem.items.get(item)); expect(mem.finds).toBe(finds + 1); if (got !== undefined) read.set(id, { at: Date.now(), value: got }); }
      }
    }
  }, { runs: 400 });
  expect(Math.min(seen.stale, seen.cached, seen.changed)).toBeGreaterThan(30);
});

it.skipIf(platform.info.os === 'windows')('读和写删任意交错、任意先后返回，写完之后发起的读一定拿到新值', async () => {
  let late = 0;
  await forAll((d) => ({ ops: d.list((x) => ({ op: x.pick(['read', 'read', 'release', 'set', 'delete', 'entrySet']), v: x.pick(['1', '2', '3']), pick: x.int(0, 3) }), 1, 14) }), async ({ ops }) => {
    const id = fresh()('c'); const item = `yuan/model-${id}`;
    mem.items.set(item, 'k0');
    const keys = keychainModelKeys({ env: {} }); const entry = keychainEntry({ env: {} });
    const pending: Promise<unknown>[] = [];
    const tick = () => new Promise((r) => setImmediate(r));
    let wrote = false;
    for (const o of ops) {
      if (o.op === 'read') { mem.hold = true; pending.push(keys.get(id)); await tick(); mem.hold = false; }
      else if (o.op === 'release') { const [next] = mem.held.splice(o.pick % Math.max(1, mem.held.length), 1); if (next) { if (wrote) late++; next(); await tick(); } }
      else {
        if (o.op === 'delete') await keys.delete(id); else if (o.op === 'set') await keys.set(id, `k${o.v}`); else await entry.set('yuan', `model-${id}`, `k${o.v}`);
        wrote = true;
        expect(await keys.get(id), o.op).toBe(mem.items.get(item));
      }
    }
    for (const release of mem.held.splice(0)) release();
    await Promise.all(pending);
    expect(await keys.get(id)).toBe(mem.items.get(item));
  }, { runs: 400 });
  expect(late).toBeGreaterThan(30);
});
