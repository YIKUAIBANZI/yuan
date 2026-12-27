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
  mountRecents(app, { ledger });
  const call = (method: string, path: string) => app.request(path, { method, headers: { 'Content-Type': 'application/json' } });
  const list = async () => ((await (await call('GET', '/api/recents')).json()) as RecentsResponse).recents;
  const add = (o: { text: string; date?: string; time?: string; now?: Date; keepDays?: number }) =>
    addRecent(ledger, { srcEventIds: ['ev-1'], timezone: TZ, source: 'owner', now: new Date(), ...o });
  return { ledger, call, list, add };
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
