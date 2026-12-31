import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { RecentsResponse } from '@yuan/shared';
import { mountRecents } from '../src/http/recents.ts';
import { Ledger } from '../src/ledger/db.ts';
import { addRecent } from '../src/recents/store.ts';

const TZ = 'Asia/Shanghai';
const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });

function setup() {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-recents-http-')));
  opened.push(ledger);
  const app = new Hono();
  mountRecents(app, { ledger, timezone: TZ });
  const call = (method: string, path: string) => app.request(path, { method, headers: { 'Content-Type': 'application/json' } });
  const list = async () => ((await (await call('GET', '/api/recents')).json()) as RecentsResponse).recents;
  const add = (o: { text: string; date?: string; time?: string; now?: Date; keepDays?: number }) =>
    addRecent(ledger, { srcEventIds: ['ev-1'], timezone: TZ, source: 'owner', now: new Date(), ...o });
  const post = async (body: unknown) => {
    const r = await app.request('/api/notebook', { method: 'POST', body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as { id: string; error?: string; conflict?: boolean } };
  };
  /** 看板上看得见的这一条：内容和还没响的提醒。 */
  const shown = async (id: string) => {
    const n = await (await call('GET', '/api/notebook')).json() as { entries: ({ id: string } & Record<'text' | 'goal' | 'topic' | 'due_on', string | null>)[]; notifications: { recent_id: string; state: string; at: string }[] };
    const e = n.entries.find((x) => x.id === id);
    return { text: e?.text, goal: e?.goal, topic: e?.topic, due_on: e?.due_on, notify_at: n.notifications.find((x) => x.recent_id === id && x.state === '待触发')?.at ?? null };
  };
  return { ledger, call, list, add, post, shown };
}

/** 一条五项都填了的待办，连同看板打开它时看到的值。 */
async function todo() {
  const s = setup();
  const { body: { id } } = await s.post({ op: 'add', kind: 'todo', text: '交稿', goal: '交终稿', topic: '工作', due_on: '2099-01-05', notify_at: '2099-01-03 09:00' });
  return { ...s, id, was: await s.shown(id) };
}
const ymd = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

it('GET 只给 live 的：办完、不要了、已过期但还没清扫的都不给', async () => {
  const { ledger, call, list, add } = setup();
  const keep = add({ text: '留着', date: ymd(3) });
  const done = add({ text: '办完了' });
  const dropped = add({ text: '不要了' });
  const stale = add({ text: '过期了', now: new Date(Date.now() - 20 * 86_400_000) });
  expect((await call('POST', `/api/recents/${done.id}/done`)).status).toBe(200);
  expect((await call('POST', `/api/recents/${dropped.id}/drop`)).status).toBe(200);
  expect(ledger.db.prepare('SELECT status FROM recents WHERE id=?').get(stale.id)).toEqual({ status: 'live' });
  expect((await list()).map((r) => r.id)).toEqual([keep.id]);
});

it('排序：带日子的在前按日子钟点，没日子的在后按最近提到', async () => {
  const { list, add } = setup();
  const t = (min: number) => new Date(Date.now() - min * 60_000);
  const oldTopic = add({ text: '早提的近况', now: t(60) });
  const late = add({ text: '后天晚上', date: ymd(2), time: '20:00' });
  const newTopic = add({ text: '刚提的近况', now: t(1) });
  const early = add({ text: '后天上午', date: ymd(2), time: '09:00' });
  const sooner = add({ text: '明天', date: ymd(1) });
  expect((await list()).map((r) => r.id)).toEqual([sooner.id, early.id, late.id, newTopic.id, oldTopic.id]);
});

it('返回的就是 RecentView 那几个字段，不带内部状态', async () => {
  const { list, add } = setup();
  const r = add({ text: '看牙', date: ymd(1), time: '15:00' });
  const [view] = await list();
  expect(Object.keys(view as object).sort()).toEqual(['at_time', 'end_date', 'id', 'on_date', 'remind_at', 'source', 'text', 'topic']);
  expect(view).toEqual({ id: r.id, text: '看牙', topic: null, on_date: ymd(1), at_time: '15:00', end_date: null, remind_at: null, source: 'owner' });
});

it('done / drop 之后列表里没有它，再点一次 404；不存在的 id 也是 404', async () => {
  const { call, list, add } = setup();
  const a = add({ text: 'a' });
  const b = add({ text: 'b' });
  for (const [id, action] of [[a.id, 'done'], [b.id, 'drop']] as const) {
    const r = await call('POST', `/api/recents/${id}/${action}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    const again = await call('POST', `/api/recents/${id}/${action}`);
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: '没有这条' });
  }
  expect(await list()).toEqual([]);
  expect((await call('POST', '/api/recents/rc-nope/done')).status).toBe(404);
  expect((await call('POST', '/api/recents/rc-nope/drop')).status).toBe(404);
});

it.each(['text', 'goal', 'topic', 'due_on', 'notify_at'] as const)('打开后 %s 在别处改过：保存回 409 冲突，什么都不写', async (field) => {
  const { post, shown, id, was } = await todo();
  const r = await post({ op: 'update', id, goal: '盖掉', topic: '', notify_at: '', was: { ...was, [field]: '旧值' } });
  expect(r).toEqual({ status: 409, body: { error: '这条内容已在别处更新', conflict: true } });
  expect(await shown(id)).toEqual(was);
});

it('看到的值都对得上：能写；只给改过的字段，主题、截止、提醒不动', async () => {
  const { post, shown, id, was } = await todo();
  expect(was.notify_at).not.toBeNull();
  expect((await post({ op: 'update', id, goal: '交定稿', was })).status).toBe(200);
  expect(await shown(id)).toEqual({ ...was, goal: '交定稿' });
});

it('不带 was 照旧直接写', async () => {
  const { post, shown, id, was } = await todo();
  expect((await post({ op: 'update', id, topic: '生活' })).status).toBe(200);
  expect(await shown(id)).toEqual({ ...was, topic: '生活' });
});

it('没有这条的 409 不算冲突', async () => {
  const { post } = setup();
  const r = await post({ op: 'update', id: 'rc-nope', topic: 'x', was: { text: 'a' } });
  expect(r.status).toBe(409);
  expect(r.body.conflict).toBeUndefined();
});
