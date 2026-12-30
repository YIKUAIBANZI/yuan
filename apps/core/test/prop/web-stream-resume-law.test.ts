import { expect, it } from 'vitest';
import { StreamHub } from '../../src/http/server.ts';
import { everyOne } from './kit.ts';

const seq = (id: string) => Number(id.split(':')[1]);
const publish = (hub: StreamHub) => hub.publish({ type: 'forgets.changed', data: {} });

it('从任一处断开重连：缺的不超过一千条时恰好补齐，超过时首条跳号看得出来', () => {
  const hub = new StreamHub(); const ids: string[] = [];
  for (let n = 0; n < 2500; n++) ids.push(publish(hub).id);
  let whole = 0; let cut = 0;
  const n = everyOne(ids.keys(), (i) => {
    const got = hub.replay(ids[i]).map((e) => seq(e.id));
    const missed = 2500 - (i + 1);
    const from = missed <= 1000 ? i + 2 : 1501;
    if (got.length !== Math.min(missed, 1000) || got.some((s, k) => s !== from + k)) throw new Error(`缺 ${missed} 条，补了 ${got.length}`);
    if (missed <= 1000) whole++; else cut++;
  });
  expect([n, whole, cut]).toEqual([2500, 1001, 1499]);
});

it('缓冲装满前后各种长度，补发接订阅每条恰好一次', () => {
  const n = everyOne([0, 1, 999, 1000, 1001], (gap) => {
    const hub = new StreamHub(); const last = publish(hub).id;
    for (let i = 0; i < gap; i++) publish(hub);
    const got = hub.replay(last).map((e) => seq(e.id));
    hub.subscribe((e) => got.push(seq(e.id)));
    publish(hub); publish(hub);
    const first = gap > 1000 ? 3 : 2;
    expect(got).toEqual(Array.from({ length: Math.min(gap, 1000) + 2 }, (_, i) => first + i));
  });
  expect(n).toBe(5);
});

it('换了一次启动的号或没带号时一条也不补', () => {
  const old = new StreamHub(); const id = publish(old).id;
  const hub = new StreamHub(); publish(hub); publish(hub);
  expect(everyOne([id, undefined, '', 'x', `${id.split(':')[0]}:`], (last) => { expect(hub.replay(last)).toEqual([]); })).toBe(5);
});
