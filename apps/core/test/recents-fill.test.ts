import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { fillRecents } from '../src/recents/fill.ts';
import { addRecent, liveRecent, liveRecents } from '../src/recents/store.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });
function rig(reply: string) {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-fill-')));
  opened.push(ledger);
  const calls: { system: string; prompt: string }[] = [];
  const run = (out: string = reply) => fillRecents({ ledger, timezone: TZ, now: NOW, owner: [{ id: 'evt-9', text: '下周三要去深圳出差' }], reply: '好，记下了',
    complete: async (system, prompt) => { calls.push({ system, prompt }); return out; } });
  const seed = (text: string, date?: string) => addRecent(ledger, { text, ...(date && { date }), source: 'owner', srcEventIds: [], timezone: TZ, now: NOW });
  const count = () => (ledger.db.prepare('SELECT COUNT(*) AS n FROM recents').get() as { n: number }).n;
  return { ledger, calls, run, seed, count };
}
const ops = (...o: object[]) => JSON.stringify({ ops: o });

describe('后台补记', () => {
  it('add：库里多一条，来源是主人，出处是这一轮来话的号', async () => {
    const f = rig(ops({ op: 'add', text: '去深圳出差', date: '2026-12-09' }));
    expect(await f.run()).toEqual({ proposed: 1, applied: 1 });
    expect(liveRecents(f.ledger)).toMatchObject([{ text: '去深圳出差', on_date: '2026-12-09', source: 'owner', src_event_ids: ['evt-9'] }]);
  });

  it('补记不准改、不准关：给 close 或 update，库里什么都不变', async () => {
    const f = rig('');
    const a = f.seed('周五看牙', '2026-12-04');
    const b = f.seed('周六聚餐', '2026-12-05');
    expect(await f.run(ops({ op: 'close', id: a.id, how: 'done' }))).toEqual({ proposed: 1, applied: 0 });
    expect(liveRecent(f.ledger, a.id)).toMatchObject({ text: '周五看牙', on_date: '2026-12-04' });
    expect(await f.run(ops({ op: 'update', id: b.id, date: '2026-12-06' }))).toEqual({ proposed: 1, applied: 0 });
    expect(liveRecent(f.ledger, b.id)).toMatchObject({ text: '周六聚餐', on_date: '2026-12-05' });
    expect(f.count()).toBe(2);
  });

  it('add 里没用到的字段写成 null 或空字符串：照样落成一条没日期的近况', async () => {
    const f = rig('');
    expect(await f.run(ops({ op: 'add', text: '公司要裁员，大家人心惶惶', date: null, time: null, until: null, remind_at: null }))).toEqual({ proposed: 1, applied: 1 });
    expect(await f.run(ops({ op: 'add', text: '最近睡得晚', date: '', time: '', until: '', remind_at: '' }))).toEqual({ proposed: 1, applied: 1 });
    expect(liveRecents(f.ledger)).toMatchObject([
      { text: '公司要裁员，大家人心惶惶', on_date: null, at_time: null, end_date: null, remind_at: null },
      { text: '最近睡得晚', on_date: null, at_time: null, end_date: null, remind_at: null }]);
  });

  it('{"ops":[]}：什么都不变，返回 0', async () => {
    const f = rig('');
    f.seed('周五看牙', '2026-12-04');
    expect(await f.run('{"ops":[]}')).toEqual({ proposed: 0, applied: 0 });
    expect(f.count()).toBe(1);
  });

  it('输出包在代码块里、前后带话：照样落', async () => {
    const f = rig('');
    expect(await f.run(`好的，补记如下：\n\`\`\`json\n${ops({ op: 'add', text: '最近在忙搬家' })}\n\`\`\`\n以上。`)).toEqual({ proposed: 1, applied: 1 });
    expect(liveRecents(f.ledger).map((r) => r.text)).toEqual(['最近在忙搬家']);
  });

  it('一批里非法的和 asked 丢掉，其余照落', async () => {
    const f = rig('');
    const old = f.seed('周五看牙', '2026-12-04');
    const n = await f.run(ops(
      { op: 'add', text: '二月三十一号的事', date: '2026-02-31' },
      { op: 'asked', id: old.id },
      { op: 'add', text: '最近睡得晚' }));
    expect(n).toEqual({ proposed: 3, applied: 1 });
    expect(liveRecents(f.ledger).map((r) => r.text).sort()).toEqual(['最近睡得晚', '周五看牙'].sort());
    expect(liveRecent(f.ledger, old.id)?.asked_at).toBeNull();
  });

  it('整段不是 JSON：抛错，库里不变', async () => {
    const f = rig('');
    f.seed('周五看牙', '2026-12-04');
    await expect(f.run('没什么要补的')).rejects.toThrow();
    expect(f.count()).toBe(1);
  });

  it('补记给了过去日期（早于今天）：自动剥掉 date 降成普通近况，不进刚过去的追问池', async () => {
    const f = rig('');
    expect(await f.run(ops({ op: 'add', text: '昨天修了个超时 bug', date: '2026-12-01', topic: '开发' }))).toEqual({ proposed: 1, applied: 1 });
    expect(liveRecents(f.ledger)).toMatchObject([{ text: '昨天修了个超时 bug', on_date: null, at_time: null, topic: '开发' }]);
  });

  it('给模型的材料：今天和星期、主人原话、元的回复、已记着的每一条（带 id），原话和回复在数据块里', async () => {
    const f = rig('');
    const a = f.seed('周五看牙', '2026-12-04');
    const b = f.seed('最近在忙搬家');
    await f.run('{"ops":[]}');
    const { system, prompt } = f.calls[0] as { system: string; prompt: string };
    expect(system.startsWith('你替元补记')).toBe(true);
    expect(prompt).toContain('2026-12-02 周三');
    expect(prompt).toMatch(/<yuan_data kind="owner_said">\n下周三要去深圳出差\n<\/yuan_data>/);
    expect(prompt).toMatch(/<yuan_data kind="yuan_reply">\n好，记下了\n<\/yuan_data>/);
    for (const r of [a, b]) expect(prompt).toContain(r.id);
    expect(prompt).toContain('周五看牙');
    expect(prompt).toContain('最近在忙搬家');
  });
});
