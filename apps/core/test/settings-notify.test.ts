import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { REPORT_MODE_LABELS, type ChannelId, type Effect, type NotifyResponse } from '@yuan/shared';
import { ChannelManager } from '../src/channels/manager.ts';
import { createSender } from '../src/channels/sender.ts';
import { listSys } from '../src/channels/sys.ts';
import type { ChannelAdapter } from '../src/channels/types.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { mountNotify } from '../src/settings/notify.ts';
import { applySettings, type Live } from '../src/settings/store.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { yuanFixture } from './agent-helpers.ts';
import { until } from './fakes/fake-sink.ts';

function stub(id: ChannelId): ChannelAdapter & { sent: unknown[]; fail: boolean } {
  const a = {
    id, binding: 'scan' as const, sent: [] as unknown[], fail: false,
    async start(sink: Parameters<ChannelAdapter['start']>[0]) { sink.setState({ state: 'connected' }); },
    async stop() {},
    async send(_to: unknown, part: unknown) { if (a.fail) throw new Error('down'); a.sent.push(part); },
  };
  return a as unknown as ChannelAdapter & { sent: unknown[]; fail: boolean };
}

async function rig(connect: ChannelId[] = ['weixin', 'telegram']) {
  const f = yuanFixture();
  const stubs = { weixin: stub('weixin'), telegram: stub('telegram') };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: connect.map(id => () => stubs[id as 'weixin' | 'telegram']), emit: () => undefined, log: () => undefined });
  manager.start(async () => undefined);
  for (const id of connect) manager.bind(id, { id: 'owner', label: 'o', chatId: `${id}-chat` });
  await until(() => connect.every(id => manager.connected(id)));
  const live: Live = { config: f.config, workers: { workers: {} } as Live['workers'], watchdog: {} as Live['watchdog'] };
  const deps = { ledger: f.ledger, live, channels: manager, emit: () => undefined } as unknown as SettingsDeps;
  const app = new Hono(); mountNotify(app, deps);
  const put = (path: string, body: unknown) => app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const send = createSender({ ledger: f.ledger, manager, emit: () => undefined, log: () => undefined });
  const effect = (payload: object): Effect => ({ id: 'e1', op_id: 'op-1', kind: 'channel_send', payload: JSON.stringify(payload), status: 'inflight', attempts: 1, next_at: null, result: null, created_at: 'now' });
  return { ...f, stubs, manager, live, app, put, send, effect };
}
const proactive = (via: string) => ({ via, text: '早', files: [], proactive: true, turn_id: 't1' });

describe('汇报方式', () => {
  it('给三个选项和示例', async () => {
    const r = await rig();
    const body = await (await r.app.request('/api/settings/notify')).json() as NotifyResponse;
    expect(body.report.mode).toBe(r.config.report.default_mode);
    expect(body.report.options.map(o => [o.id, o.label, o.sample.length])).toEqual([['phase', REPORT_MODE_LABELS.phase, 3], ['mute', REPORT_MODE_LABELS.mute, 2], ['all_done', REPORT_MODE_LABELS.all_done, 1]]);
  });

  it('改成全部完成后：之后派的票用新方式，之前的不变，重启后还是', async () => {
    const r = await rig();
    const dispatch = (op: string) => new Tickets(r.ledger, r.live.config.report).dispatch(op, { title: '整理', goal: '整理', taskDir: r.dataDir, worker: 'w', threadId: 'thr-main', nodeId: 'n' });
    const before = dispatch('op-a');
    const res = await r.put('/api/settings/notify/report', { mode: 'all_done' });
    expect(((await res.json()) as NotifyResponse).report.mode).toBe('all_done');
    const after = dispatch('op-b');
    expect([before.report_mode, after.report_mode]).toEqual(['phase', 'all_done']);
    expect(new Tickets(r.ledger).get(before.id)?.report_mode).toBe('phase');
    r.live.config.report.default_mode = 'phase';
    applySettings(r.ledger, r.live);
    expect(r.live.config.report.default_mode).toBe('all_done');
    expect((await r.put('/api/settings/notify/report', { mode: 'loud' })).status).toBe(400);
  });
});

describe('主动消息发到哪', () => {
  it('没排过：先发来话渠道；排过：先发主人排第一的；排第一的没连着就发下一个；都不算改发', async () => {
    const r = await rig();
    await r.send(r.effect(proactive('weixin')));
    expect([r.stubs.weixin.sent.length, r.stubs.telegram.sent.length]).toEqual([1, 0]);
    const res = await r.put('/api/settings/notify/channels', { order: ['telegram', 'weixin'] });
    expect(((await res.json()) as NotifyResponse).channels.map(c => c.id)).toEqual(['telegram', 'weixin']);
    await r.send(r.effect(proactive('weixin')));
    expect([r.stubs.weixin.sent.length, r.stubs.telegram.sent.length]).toEqual([1, 1]);
    expect(listSys(r.ledger, undefined)).toEqual([]);
    r.stubs.telegram.fail = true;
    await r.send(r.effect(proactive('weixin')));
    expect(r.stubs.weixin.sent.length).toBe(2);
    expect(listSys(r.ledger, undefined).map(l => l.text)).toEqual(['Telegram没发出去，改发 微信']);
  });

  it('主人最近在看板上说话：没排过主动的话只在看板上，排过就发往排第一的', async () => {
    const r = await rig();
    expect(r.ledger.lastVia()).toBe('web');
    await r.put('/api/settings/notify/channels', { order: ['telegram', 'weixin'] });
    expect(r.ledger.lastVia()).toBe('telegram');
    expect(await r.send(r.effect(proactive('telegram')))).toEqual({ sent_via: 'telegram' });
  });

  it('排第一的没连着：跳过它', async () => {
    const r = await rig(['weixin']);
    await r.put('/api/settings/notify/channels', { order: ['telegram', 'weixin'] });
    await r.send(r.effect(proactive('weixin')));
    expect(r.stubs.weixin.sent.length).toBe(1);
    expect(listSys(r.ledger, undefined)).toEqual([]);
  });

  it('回话不受排序影响；坏的次序被拒', async () => {
    const r = await rig();
    await r.put('/api/settings/notify/channels', { order: ['telegram', 'weixin'] });
    await r.send(r.effect({ ...proactive('weixin'), proactive: false }));
    expect([r.stubs.weixin.sent.length, r.stubs.telegram.sent.length]).toEqual([1, 0]);
    for (const order of [['telegram', 'telegram'], ['web'], ['qq'], 'telegram'])
      expect((await r.put('/api/settings/notify/channels', { order })).status).toBe(400);
  });
});

describe('改名字', () => {
  it('改完运行中的配置就变；空的和太长的被拒', async () => {
    const r = await rig();
    const res = await r.put('/api/settings/name', { name: '  小元  ' });
    expect(await res.json()).toEqual({ name: '小元' });
    expect(r.live.config.agent.name).toBe('小元');
    for (const name of ['   ', '一二三四五六七八九十一二三四五六七八九十一']) {
      const bad = await r.put('/api/settings/name', { name });
      expect([bad.status, await bad.json()]).toEqual([400, { error: '名字要 1 到 20 个字' }]);
    }
    expect(r.live.config.agent.name).toBe('小元');
  });
});
