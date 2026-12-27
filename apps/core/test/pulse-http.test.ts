import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent, PulseView, SettingChangesResponse } from '@yuan/shared';
import { settingTools } from '../src/agent/tools/settings.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { mountPulse } from '../src/http/pulse.ts';
import { Ledger } from '../src/ledger/db.ts';
import { startPulse, type PulseRun } from '../src/pulse/pulse.ts';
import { mountChanges } from '../src/settings/changes.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { getSetting } from '../src/settings/store.ts';
import { present, testConfig, testLive } from './helpers.ts';

const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(`${s}+08:00`);
const HOUR = 3_600_000;

const opened: { stop(): void; ledger: Ledger }[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at('2026-12-02T10:00:00')); });
afterEach(() => { vi.useRealTimers(); for (const o of opened.splice(0)) { o.stop(); o.ledger.close(); } });

function rig(replies: string[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-pulse-http-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  config.timezone = TZ;
  const ledger = new Ledger(dataDir);
  const live = testLive(config);
  const events: CoreEvent[] = [];
  const pulses = () => events.flatMap((e) => e.type === 'pulse.updated' ? [e.data as PulseView] : []);
  const accepted: { scheduleName: string; text: string }[] = [];
  const prompts: string[] = [];
  const queue = [...replies];
  const yuan = {
    onTurnEnd: () => undefined,
    pulseSoon: (run: PulseRun) => run({ now: new Date(), memory: '主人在做外贸', complete: async (_system, prompt) => { prompts.push(prompt); return queue.shift() ?? '{"do":null,"watch":[]}'; } }),
  };
  const pulse = startPulse({
    ledger, dataDir, timezone: TZ, yuan, tickMs: 2_000_000_000, hub: { publish: (e) => { events.push(e); } },
    search: async () => [{ title: '新版发布', url: 'https://example.com/a', snippet: '带数据' }],
    accept: (input) => { accepted.push({ scheduleName: input.scheduleName, text: input.text }); return { event_id: `in-pulse-${accepted.length}` }; },
  });
  opened.push({ stop: pulse.stop, ledger });
  const emit = (e: CoreEvent) => { events.push(e); };
  const app = new Hono();
  mountPulse(app, { ledger, live, emit, pulse });
  mountChanges(app, { ledger, live, emit } as unknown as SettingsDeps);
  const get = async () => (await app.request('/api/pulse')).json() as Promise<PulseView>;
  const patch = (body: unknown) => app.request('/api/pulse', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const row = (at_: string, kind: string, extra: { title?: string; outcome?: string; inbound?: string } = {}) =>
    Number(ledger.db.prepare('INSERT INTO pulse_runs (at,kind,title,outcome,inbound_id) VALUES (?,?,?,?,?)').run(at(at_).toISOString(), kind, extra.title ?? null, extra.outcome ?? null, extra.inbound ?? null).lastInsertRowid);
  const tools = settingTools({ ledger, live, emit })({ turn: { turnId: 'turn-7' } } as ToolEnv);
  const call = async (name: string, args: object) => (await present(tools.find((t) => t.name === name)).execute('x', args) as { details: { text: string } }).details.text;
  const changeRows = () => ledger.db.prepare("SELECT key,before,after,actor FROM setting_changes WHERE key='pulse' ORDER BY id").all() as { key: string; before: string | null; after: string; actor: string }[];
  return { ledger, app, pulse, get, patch, row, events, pulses, accepted, prompts, call, changeRows };
}

describe('GET /api/pulse：看板上那一拍', () => {
  it('从没设过：默认开，今天 0 条，上限 3，没有最近一拍，没有记录', async () => {
    const f = rig();
    expect(await f.get()).toEqual({ enabled: true, today: 0, max: 3, last_at: null, runs: [] });
  });

  it('只列先做和看到的，最近 7 次、新的在前；idle 不进列表但算最近一拍；先做带票号，看到的不带', async () => {
    const f = rig();
    f.ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tk-1','写周报','g','running',?,'x','x')")
      .run(JSON.stringify({ src_event_ids: ['in-pulse-9', 'in-weekly'] }));
    for (let h = 1; h <= 6; h++) f.row(`2026-11-30T0${h}:00:00`, 'watch', { outcome: 'silent' });
    f.row('2026-12-01T09:00:00', 'do', { title: '整理发票', inbound: 'in-pulse-8', outcome: 'sent' });
    f.row('2026-12-02T08:00:00', 'watch', { outcome: 'sent', inbound: 'in-pulse-10' });
    f.row('2026-12-02T09:00:00', 'do', { title: '写周报草稿', inbound: 'in-pulse-9' });
    f.row('2026-12-02T09:30:00', 'idle');
    const view = await f.get();
    expect(view.runs).toHaveLength(7);
    expect(view.runs.map((r) => [r.kind, r.title, r.outcome, r.ticket_id])).toEqual([
      ['do', '写周报草稿', null, 'tk-1'], ['watch', null, 'sent', null], ['do', '整理发票', 'sent', null],
      ['watch', null, 'silent', null], ['watch', null, 'silent', null], ['watch', null, 'silent', null], ['watch', null, 'silent', null],
    ]);
    expect(view.last_at).toBe(at('2026-12-02T09:30:00').toISOString());
    // 今天算数的：先做 1 条，看到并说了的 1 条；昨天的不算
    expect(view).toMatchObject({ enabled: true, today: 2, max: 3 });
  });
});

describe('PATCH /api/pulse：开关', () => {
  it('关掉：返回新的样子，设置里记下一笔（旧值是开），到点也不判了', async () => {
    const f = rig();
    const res = await f.patch({ enabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false });
    expect(getSetting(f.ledger, 'pulse')).toBe(false);
    expect(f.changeRows()).toEqual([{ key: 'pulse', before: 'true', after: 'false', actor: 'owner' }]);
    f.row('2026-12-02T08:00:00', 'idle');
    f.ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-spoke','chat','在吗',1,?)").run(new Date(Date.now() - HOUR).toISOString());
    await f.pulse.tick();
    expect(f.prompts).toEqual([]);
  });

  it('关了再撤销：开回来，看板收到两次推送，后一次是开着的', async () => {
    const f = rig();
    await f.patch({ enabled: false });
    const { id } = f.ledger.db.prepare("SELECT id FROM setting_changes WHERE key='pulse'").get() as { id: number };
    const res = await f.app.request(`/api/settings/changes/${id}/undo`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as SettingChangesResponse).changes).toEqual([]);
    expect(getSetting(f.ledger, 'pulse')).toBe(true);
    expect(f.pulses().map((p) => p.enabled)).toEqual([false, true]);
  });

  it.each([
    ['缺 enabled', {}], ['不是布尔', { enabled: 'false' }], ['多了别的字段', { enabled: true, max: 9 }], ['不是对象', 'false'],
  ])('请求体不对（%s）：400，设置不变', async (_name, body) => {
    const f = rig();
    const res = await f.patch(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: '只接受 enabled（布尔）' });
    expect(getSetting(f.ledger, 'pulse')).toBeUndefined();
    expect(f.pulses()).toEqual([]);
  });

  it('请求体不是 JSON：400', async () => {
    const f = rig();
    const res = await f.app.request('/api/pulse', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/pulse/run：现在看一眼', () => {
  it('半夜、主人没说过话、今天已满 3 条、10 分钟前刚判过、刚看过：照样判一次，起「看到的」，返回最新的样子', async () => {
    vi.setSystemTime(at('2026-12-02T03:00:00'));
    const f = rig(['{"do":null,"watch":["AI agent release"]}', '{"pick":[{"n":1,"why":"和外贸 agent 对得上"}]}']);
    f.row('2026-12-02T01:00:00', 'do', { title: '甲' }); f.row('2026-12-02T01:10:00', 'do', { title: '乙' }); f.row('2026-12-02T01:20:00', 'do', { title: '丙' });
    f.row('2026-12-02T02:50:00', 'watch', { outcome: 'silent' });
    const res = await f.app.request('/api/pulse/run', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(f.prompts).toHaveLength(2);
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['看到的']);
    const view = (await res.json()) as PulseView;
    expect(view.runs[0]).toMatchObject({ kind: 'watch', outcome: null, inbound_id: 'in-pulse-1' });
    expect(view.last_at).toBe(new Date().toISOString());
  });

  it('同样的时候，不点就不判', async () => {
    vi.setSystemTime(at('2026-12-02T03:00:00'));
    const f = rig();
    f.ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-spoke','chat','在吗',1,?)").run(new Date(Date.now() - HOUR).toISOString());
    await f.pulse.tick();
    expect(f.prompts).toEqual([]);
  });

  it('判完什么都没起：返回的最近一拍是刚落的这一行，列表里没有它', async () => {
    const f = rig();
    const res = await f.app.request('/api/pulse/run', { method: 'POST' });
    const view = (await res.json()) as PulseView;
    expect(view).toMatchObject({ last_at: new Date().toISOString(), runs: [] });
    expect(f.accepted).toEqual([]);
  });

  it('有要先做的也一样：起「先做」，列表里带标题', async () => {
    const f = rig([JSON.stringify({ do: { title: '写周报草稿', from: 'in-weekly', todo: '汇总数据' }, watch: [] })]);
    f.ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-weekly','chat','今天把周报草稿弄了',1,?)").run(at('2026-12-01T15:00:00').toISOString());
    const view = (await (await f.app.request('/api/pulse/run', { method: 'POST' })).json()) as PulseView;
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['先做']);
    expect(view.runs.map((r) => [r.kind, r.title])).toEqual([['do', '写周报草稿']]);
    expect(view.today).toBe(1);
  });
});

describe('看板收到的 pulse.updated', () => {
  it('点「现在看一眼」：起行时推一次，没起轮就收（silent）再推一次，最后那次的数和 GET 一样', async () => {
    const f = rig(['{"do":null,"watch":["x"]}', '{"pick":[]}']);
    await f.app.request('/api/pulse/run', { method: 'POST' });
    const pushed = f.pulses();
    expect(pushed.map((p) => p.runs[0]?.outcome)).toEqual([null, 'silent']);
    expect(pushed.at(-1)).toEqual(await f.get());
  });

  it('看板上改开关：推一次，带改完后的样子', async () => {
    const f = rig();
    await f.patch({ enabled: false });
    expect(f.pulses().map((p) => p.enabled)).toEqual([false]);
    expect(f.events.some((e) => e.type === 'settings.changed')).toBe(true);
  });

  it('元在聊天里说关：改设置工具也推，带改完后的样子；说恢复再推一次', async () => {
    const f = rig();
    expect(await f.call('change_setting', { setting: 'pulse', value: false })).toContain('主动：关');
    expect(await f.call('change_setting', { setting: 'pulse', value: true })).toContain('主动：开');
    expect(f.pulses().map((p) => p.enabled)).toEqual([false, true]);
  });

  it('改别的设置不推', async () => {
    const f = rig();
    await f.call('change_setting', { setting: 'name', value: '小元' });
    expect(f.pulses()).toEqual([]);
  });
});
