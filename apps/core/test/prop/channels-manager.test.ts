/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ChannelId, ChannelState, Effect, Via } from '@yuan/shared';
import { ChannelManager, type ChannelFactory } from '../../src/channels/manager.ts';
import { createSender } from '../../src/channels/sender.ts';
import type { ChannelAdapter, ChannelSink } from '../../src/channels/types.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { setSetting } from '../../src/settings/store.ts';
import { forAll, product } from './kit.ts';

const open = () => { const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-mgr-')); return { dataDir, ledger: new Ledger(dataDir) }; };
const tick = () => new Promise((r) => setImmediate(r));
const STATES = ['off', 'connecting', 'connected', 'disconnected', 'needs_scan'] as const;

it('断开之后适配器不运行、状态一直是未连接，直到主人再连', async () => {
  const { dataDir, ledger } = open();
  let offChecks = 0;
  let lateReports = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['disconnect', 'reconnect', 'renew', 'restart', 'report', 'bind', 'release'] as const), id: d.pick(['telegram', 'feishu'] as const), n: d.int(0, 9), state: d.pick(STATES) }), 1, 10), async (ops) => {
    for (const t of ['settings', 'channel_bindings']) ledger.db.prepare(`DELETE FROM ${t}`).run();
    const all: { id: ChannelId; running: boolean; sink?: ChannelSink; manager: number }[] = [];
    const slow: (() => void)[] = [];
    let generation = 0;
    const factory = (id: ChannelId): ChannelFactory => () => {
      const a = { id, running: false, manager: generation } as (typeof all)[number];
      all.push(a);
      return { id, binding: 'code',
        async start(sink) { a.running = true; a.sink = sink; sink.setState({ state: 'connected' }); },
        // 停得慢的适配器：停下来之前主人还能接着点。
        stop: () => new Promise<void>((done) => { slow.push(() => { a.running = false; done(); }); }),
        send: async () => {} } satisfies ChannelAdapter;
    };
    const boot = () => { generation++; const m = new ChannelManager({ ledger, dataDir, factories: [factory('telegram'), factory('feishu')], emit: () => {}, log: () => {} }); m.start(async () => {}); return m; };
    let manager = boot();
    const off = new Set<ChannelId>();
    const flights: Promise<unknown>[] = [];
    const drain = async () => { for (let i = 0; i < 20; i++) { while (slow.length) slow.shift()!(); await tick(); } await Promise.all(flights); };
    for (const { op, id, n, state } of ops) {
      if (op === 'disconnect') { off.add(id); flights.push(manager.disconnect(id)); }
      else if (op === 'reconnect') { off.delete(id); flights.push(manager.reconnect(id)); }
      else if (op === 'renew') { off.delete(id); flights.push(manager.renew(id, n % 2 === 0)); }
      else if (op === 'release') slow.shift()?.();
      else if (op === 'bind') { if (!off.has(id)) manager.bind(id, { id: 'o', label: 'o', chatId: 'c' }); }
      else if (op === 'report') { const a = all[n % all.length]; if (a?.sink) { if (off.has(a.id)) lateReports++; a.sink.setState({ state }); } }
      else { const stopping = manager.stop(); await drain(); await stopping; manager = boot(); }
      await tick();
      for (const channel of off) { offChecks++; expect(manager.view(channel).state).toBe('off'); expect(manager.adapter(channel)).toBeUndefined(); }
    }
    await drain();
    for (const channel of ['telegram', 'feishu'] as const) {
      const running = all.filter((a) => a.id === channel && a.manager === generation && a.running).length;
      if (off.has(channel)) expect([channel, running, manager.view(channel).state]).toEqual([channel, 0, 'off']);
      else expect(manager.adapter(channel)).toBeDefined();
    }
    const stopping = manager.stop(); await drain(); await stopping;
  }, { runs: 400 });
  expect(offChecks).toBeGreaterThan(300);
  expect(lateReports).toBeGreaterThan(45);
  ledger.close();
});

it('主动消息只走当下发得出去的渠道', async () => {
  const { dataDir, ledger } = open();
  const IDS = ['telegram', 'feishu', 'weixin'] as const;
  const sinks = new Map<ChannelId, ChannelSink>();
  let sent: ChannelId[] = [];
  const manager = new ChannelManager({ ledger, dataDir, emit: () => {}, log: () => {}, factories: IDS.map((id): ChannelFactory => () => ({
    id, binding: 'code', ...(id === 'weixin' && { needsContext: true as const }),
    start: async (s) => { sinks.set(id, s); }, stop: async () => {}, send: async () => { sent.push(id); },
  })) });
  manager.start(async () => {});
  const send = createSender({ ledger, manager, emit: () => {}, log: () => {} });
  const shapes = ['off', 'down', 'unbound', 'silent', 'ready'] as const;
  let n = 0;
  let skipped = 0;
  let none = 0;
  for (const [tg, fs, wx, via, order] of product(shapes, shapes, shapes, ['web', 'telegram', 'feishu', 'weixin'] as const, [[], ['weixin', 'telegram']])) {
    ledger.db.prepare('DELETE FROM channel_bindings').run();
    setSetting(ledger, 'channels.order', [...order]);
    const shape = { telegram: tg, feishu: fs, weixin: wx };
    for (const id of IDS) {
      const s = shape[id];
      sinks.get(id)!.setState({ state: (s === 'off' ? 'off' : s === 'down' ? 'disconnected' : 'connected') as ChannelState });
      if (s !== 'unbound') manager.bind(id, { id: 'o', label: 'o', chatId: 'c', ...(s === 'ready' && { contextToken: 'ctx' }) });
    }
    // 别的渠道不要 context_token，连着、绑了就发得出去。
    const can = IDS.filter((id) => shape[id] === 'ready' || (shape[id] === 'silent' && id !== 'weixin'));
    sent = [];
    const effect = { op_id: `op-${++n}`, attempts: 0, payload: JSON.stringify({ via: via as Via, text: '好', files: [], proactive: true, turn_id: 't' }) } as Effect;
    if (!can.length) { none++; await expect(send(effect)).rejects.toThrow(); expect(sent).toEqual([]); continue; }
    await send(effect);
    expect({ shape, via, sent: sent.length, ok: can.includes(sent[0] as never) }).toEqual({ shape, via, sent: 1, ok: true });
    if (shape.weixin === 'silent') skipped++;
  }
  expect(n).toBe(1000);
  expect(skipped).toBeGreaterThan(100);
  expect(none).toBeGreaterThan(20);
  await manager.stop();
  ledger.close();
});

it('停完之后适配器迟到的回报既不写账本也不抛', async () => {
  let late = 0;
  let failedStarts = 0;
  await forAll((d) => ({
    reports: d.list(() => ({ id: d.pick(['telegram', 'feishu', 'weixin'] as const), state: d.pick(STATES) }), 1, 6),
    bound: d.bool(),
    before: d.list(() => d.pick(STATES), 0, 3),
    reject: d.bool(),
  }), async ({ reports, bound, before, reject }) => {
    const { dataDir, ledger } = open();
    const sinks = new Map<ChannelId, ChannelSink>();
    let fail: ((e: Error) => void) | undefined;
    const logs: string[] = [];
    let emitted = 0;
    const manager = new ChannelManager({ ledger, dataDir, emit: () => { emitted++; }, log: (t) => logs.push(t), factories: (['telegram', 'feishu', 'weixin'] as const).map((id): ChannelFactory => () => ({
      id, binding: 'code', stop: async () => {}, send: async () => {},
      start: (s) => { sinks.set(id, s); return id === 'weixin' && reject ? new Promise<void>((_, no) => { fail = no; }) : Promise.resolve(); },
    })) });
    manager.start(async () => {});
    if (bound) for (const id of sinks.keys()) manager.bind(id, { id: 'o', label: 'o', chatId: 'c' });
    for (const state of before) sinks.get('telegram')!.setState({ state });
    await manager.stop();
    ledger.close();
    const was = emitted;
    for (const { id, state } of reports) { late++; expect(() => sinks.get(id)!.setState({ state })).not.toThrow(); }
    if (fail) { failedStarts++; fail(new Error('连不上')); await tick(); expect(logs).toHaveLength(1); }
    expect(emitted).toBe(was);
  }, { runs: 12 });
  expect(late).toBeGreaterThan(20);
  expect(failedStarts).toBeGreaterThan(2);
});
