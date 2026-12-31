import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { callOps, replayTools } from '../../src/agent/replay-tools.ts';
import { taskTools } from '../../src/agent/tools/tasks.ts';
import type { YuanTool } from '../../src/agent/types.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { git } from '../../src/workers/worktree.ts';
import { testConfig, testWorkers } from '../helpers.ts';
import { forAll, type Draw } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-ops-'));
const config = testConfig(dir, 'http://127.0.0.1:1');
const ledger = new Ledger(dir);
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
let turns = 0;

type Call = { tool: string; a: number; b: string; flip: boolean };
const call = (d: Draw): Call => ({ tool: d.pick(['dispatch', 'stop']), a: d.int(0, 2), b: d.pick(['x', 'y']), flip: d.bool() });
/** 键的先后打乱，内容一样。 */
const argsOf = (c: Call) => (c.flip ? { nest: { q: c.b, p: c.a }, a: c.a } : { a: c.a, nest: { p: c.a, q: c.b } });
const same = (c: Call) => `${c.tool} ${c.a} ${c.b}`;

it('任意多次重试里：参数不同的调用拿到的操作号一定不同，同一参数的第几次重放拿到同一个号', async () => {
  const seen = { replayed: 0, different: 0, repeated: 0 };
  await forAll((d) => d.list((x) => x.list(call, 0, 6), 2, 4), (attempts) => {
    const owner = new Map<string, string>(); const given = new Map<string, string>();
    for (const calls of attempts) {
      const opOf = callOps('turn-1'); const nth = new Map<string, number>();
      for (const c of calls) {
        const n = (nth.get(same(c)) ?? 0) + 1; nth.set(same(c), n);
        const id = `${same(c)} #${n}`;
        const op = opOf('p', c.tool, argsOf(c));
        if (given.has(id)) { seen.replayed++; expect(op, id).toBe(given.get(id)); }
        else { expect(owner.get(op), `${id} 撞号`).toBeUndefined(); if (n > 1) seen.repeated++; else if (owner.size) seen.different++; }
        owner.set(op, id); given.set(id, op);
      }
    }
  });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(30);
});

it('工具调用序列在任意一步断掉再重试（换了调用号和参数键序）：副作用次数不超过头一回要做的次数', async () => {
  const seen = { interrupted: 0, died: 0, reused: 0, twice: 0 };
  await forAll((d) => ({ script: d.list(call, 1, 6), attempts: d.list((x) => ({ stop: x.int(0, 6), dies: x.bool(), order: x.int(0, 5) }), 1, 3) }), async ({ script, attempts }) => {
    const turnId = `turn-r${++turns}`;
    const effects = new Map<string, number>(); const want = new Map<string, number>();
    const last = [...attempts, { stop: 99, dies: false, order: 0 }];
    for (const [i, { stop, dies, order }] of last.entries()) {
      // 重试时模型可能换个先后。
      const calls = order % script.length ? [...script.slice(order % script.length), ...script.slice(0, order % script.length)] : script;
      const nth = new Map<string, number>(); let at = 0;
      const tools = replayTools(ledger.db, turnId, ['dispatch', 'stop'].map((name): YuanTool => ({ name, label: name, description: name, parameters: {} as never,
        execute: async (_id, args) => {
          const a = args as { a: number; nest: { q: string } }; const key = `${name} ${a.a} ${a.nest.q}`;
          effects.set(key, (effects.get(key) ?? 0) + 1);
          if (dies && at === stop) { seen.died++; throw new Error('做完就崩，回执没写上'); }
          return { content: [{ type: 'text', text: key }], details: {} };
        } })), () => ({}));
      for (const c of calls) {
        if (at === stop && !dies) { seen.interrupted++; break; }
        const n = (nth.get(same(c)) ?? 0) + 1; nth.set(same(c), n);
        const had = effects.get(same(c)) ?? 0;
        try { await (tools.find((t) => t.name === c.tool) as YuanTool).execute(`${i}-${at}`, argsOf(c)); }
        catch { break; }
        if ((effects.get(same(c)) ?? 0) === had) seen.reused++;
        at++;
      }
      // 某个参数头一回出现的那次尝试里要了几次，就是它最多做几次。
      for (const [key, n] of nth) if (!want.has(key)) want.set(key, n);
    }
    for (const c of script) {
      const n = effects.get(same(c)) ?? 0;
      expect(n, same(c)).toBeGreaterThan(0);
      expect(n, same(c)).toBeLessThanOrEqual(want.get(same(c)) as number);
      if (n > 1) seen.twice++;
    }
  }, { runs: 200 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});

it('派工工具换手重试：同样的要求拿回原票号，不同的要求拿到别的票号', async () => {
  const repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: config.timezone });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const seen = { reused: 0, fresh: 0 };
  await forAll((d) => d.list((x) => x.list((y) => y.pick(['甲', '乙', '丙']), 1, 3), 2, 3), async (attempts) => {
    const turnId = `turn-d${++turns}`;
    const ticketOf = new Map<string, string[]>(); const owner = new Map<string, string>();
    for (const titles of attempts) {
      const tools = replayTools(ledger.db, turnId, taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: dir, deviceId: 'mac', turnId, threadId: 'thr-main', srcEventIds: ['ev-same'], wake: vi.fn(), updated: vi.fn() }), () => ({}));
      const nth = new Map<string, number>();
      for (const title of titles) {
        const n = nth.get(title) ?? 0; nth.set(title, n + 1);
        const id = ((await (tools.find((t) => t.name === 'dispatch_task') as YuanTool).execute('c', { title, goal: title, repo })).details as { ticket_id?: string }).ticket_id as string;
        expect(id, '没派出去').toBeTruthy();
        expect(owner.get(id) ?? title, `${title} 拿到了别人的票`).toBe(title);
        owner.set(id, title);
        const had = ticketOf.get(title) ?? [];
        if (had[n]) { seen.reused++; expect(id).toBe(had[n]); } else { seen.fresh++; had[n] = id; ticketOf.set(title, had); }
        // 接手者比前面多要一次时复用最后一张。
        if (had.length > 1) break;
      }
    }
  }, { runs: 12 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(8);
});
