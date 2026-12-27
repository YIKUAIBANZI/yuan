import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { addRecent } from '../src/recents/store.ts';
import { createSchedule } from '../src/scheduler/store.ts';
import { refreshSuggestions } from '../src/suggest/generate.ts';
import { closeSuggestion, liveSuggestions, replaceSuggestions } from '../src/suggest/store.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');
const DAY = 86_400_000;
const item = (n: number) => ({ title: `事${n}`, why: `理由${n}`, ask: `帮我做事${n}` });

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });
function rig(reply: string | (() => string) = '{"items":[]}') {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-suggest-gen-')));
  opened.push(ledger);
  const calls: { system: string; prompt: string }[] = [];
  const run = (out?: string) => refreshSuggestions({ ledger, timezone: TZ, now: NOW, memory: '主人在做外贸',
    complete: async (system, prompt) => { calls.push({ system, prompt }); return out ?? (typeof reply === 'string' ? reply : reply()); } });
  const said = (body: string, ago: number, source = 'chat') =>
    ledger.db.prepare('INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,?,?,1,?)').run(`in-${Math.random().toString(36).slice(2)}`, source, body, new Date(NOW.getTime() - ago).toISOString());
  const titles = () => liveSuggestions(ledger).map((s) => s.title);
  const prompt = () => (calls.at(-1) as { prompt: string }).prompt;
  const blockOf = (kind: string) => new RegExp(`<yuan_data kind="${kind}">\\n([\\s\\S]*?)\\n</yuan_data>`).exec(prompt())?.[1] ?? '';
  return { ledger, calls, run, said, titles, prompt, blockOf };
}
const items = (...o: object[]) => JSON.stringify({ items: o });

describe('生成推荐：落库', () => {
  it('模型给 6 条：空标题、标题超 40 字、缺 ask 的丢掉，其余按原顺序最多留 3 条', async () => {
    const f = rig();
    const out = items(
      { title: '', why: '理由', ask: '帮我做' },
      item(1),
      { title: '长'.repeat(41), why: '理由', ask: '帮我做' },
      { title: '缺 ask', why: '理由' },
      item(2), item(3), item(4));
    expect(await f.run(out)).toEqual({ proposed: 7, kept: 3 });
    expect(f.titles()).toEqual(['事1', '事2', '事3']);
  });

  it('title 刚好 40 字留下', async () => {
    const f = rig();
    expect(await f.run(items({ title: '长'.repeat(40), why: '理由', ask: '帮我做' }))).toEqual({ proposed: 1, kept: 1 });
  });

  it('JSON 包在代码块里、前后带话：照样读得出', async () => {
    const f = rig();
    expect(await f.run(`好的，推荐如下：\n\`\`\`json\n${items(item(1))}\n\`\`\`\n以上。`)).toEqual({ proposed: 1, kept: 1 });
    expect(f.titles()).toEqual(['事1']);
  });

  it('新一批整批换掉旧的；新一批是空的，旧的也被换掉', async () => {
    const f = rig();
    await f.run(items(item(1), item(2)));
    await f.run(items(item(3)));
    expect(f.titles()).toEqual(['事3']);
    expect(await f.run('{"items":[]}')).toEqual({ proposed: 0, kept: 0 });
    expect(f.titles()).toEqual([]);
  });

  it('模型抛错：refresh 抛，旧的一批原样还在', async () => {
    const f = rig();
    replaceSuggestions(f.ledger, [item(1), item(2)], NOW);
    await expect(refreshSuggestions({ ledger: f.ledger, timezone: TZ, now: NOW, memory: '', complete: async () => { throw new Error('挂了'); } })).rejects.toThrow('挂了');
    expect(f.titles()).toEqual(['事1', '事2']);
  });

  it('回的不是 JSON：refresh 抛，旧的一批原样还在', async () => {
    const f = rig();
    replaceSuggestions(f.ledger, [item(1)], NOW);
    await expect(f.run('今天没什么好推荐的')).rejects.toThrow();
    await expect(f.run('{"items":"不是数组"}')).rejects.toThrow();
    expect(f.titles()).toEqual(['事1']);
  });
});

describe('生成推荐：给模型的材料', () => {
  it('系统提示词和材料分开传；材料都包成数据块', async () => {
    const f = rig();
    await f.run();
    const [{ system, prompt }] = f.calls as [{ system: string; prompt: string }];
    expect(system).not.toBe('');
    expect(prompt).not.toContain(system);
    expect(prompt).toContain('2026-12-02 周三');
    for (const kind of ['owner_said', 'recents', 'tasks', 'plans', 'waits', 'schedules', 'memory', 'suggestions', 'taken', 'dropped'])
      expect(prompt).toContain(`<yuan_data kind="${kind}">`);
    expect(f.blockOf('memory')).toBe('主人在做外贸');
  });

  it('主人近 7 天的话：按时间先后、每行带日期；7 天以前的不在', async () => {
    const f = rig();
    f.said('三天前说的', 3 * DAY);
    f.said('昨天说的', 1 * DAY);
    f.said('八天前说的', 8 * DAY);
    f.said('五天前说的', 5 * DAY);
    await f.run();
    expect(f.blockOf('owner_said').split('\n')).toEqual(['2026-11-27 五天前说的', '2026-11-29 三天前说的', '2026-12-01 昨天说的']);
  });

  it('别的来源的 inbound（工人结果、定时）不算主人的话', async () => {
    const f = rig();
    f.said('主人亲口说的', DAY);
    f.said('工人交回来的结果', DAY, 'worker');
    f.said('定时唤醒的提示', DAY, 'schedule');
    await f.run();
    expect(f.blockOf('owner_said')).toContain('主人亲口说的');
    expect(f.prompt()).not.toContain('工人交回来的结果');
    expect(f.prompt()).not.toContain('定时唤醒的提示');
  });

  it('浅记：不是主人说的带「（来自 mail）」，主人说的不带', async () => {
    const f = rig();
    const add = (text: string, source: 'owner' | 'mail') => addRecent(f.ledger, { text, source, srcEventIds: [], timezone: TZ, now: NOW });
    add('周五看牙', 'owner');
    add('房东发来续租邮件', 'mail');
    await f.run();
    const lines = f.blockOf('recents').split('\n');
    expect(lines.find((l) => l.includes('周五看牙'))).not.toContain('来自');
    expect(lines.find((l) => l.includes('房东发来续租邮件'))).toContain('（来自 mail）');
  });

  it('点过去做的、点过不要了的、上一批还在的，各在各的块里', async () => {
    const f = rig();
    replaceSuggestions(f.ledger, [item(1), item(2), item(3)], new Date(NOW.getTime() - DAY));
    const [a, b] = liveSuggestions(f.ledger);
    closeSuggestion(f.ledger, (a as { id: string }).id, 'taken', new Date(NOW.getTime() - DAY));
    closeSuggestion(f.ledger, (b as { id: string }).id, 'dropped', new Date(NOW.getTime() - DAY));
    await f.run();
    expect(f.blockOf('taken')).toBe('事1');
    expect(f.blockOf('dropped')).toBe('事2');
    expect(f.blockOf('suggestions')).toContain('事3');
    expect(f.blockOf('suggestions')).not.toContain('事1');
    expect(f.blockOf('suggestions')).not.toContain('事2');
  });

  it('在办的票、没做完的清单、等回话的、开着的定时任务的名字都在', async () => {
    const f = rig();
    const ticket = new Tickets(f.ledger).dispatch('dispatch-1', { title: '重构账本导出', goal: '把导出拆开', repo: mkdtempSync(join(tmpdir(), 'yuan-suggest-repo-')), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
    f.ledger.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(NOW.toISOString(), ticket.id);
    f.ledger.db.prepare("INSERT INTO plans (id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES ('p1','搬家清单','thr-main','t','[]','active',1,?,?)").run(NOW.toISOString(), NOW.toISOString());
    f.ledger.db.prepare("INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,updated_at) VALUES ('s1','p1','a',0,'订搬家公司','订好','{}','[]','pending',?)").run(NOW.toISOString());
    f.ledger.db.prepare("INSERT INTO waits (id,episode_id,inbound_id,turn_id,title,missing,status,asked_at) VALUES ('w1','e','i','t','订机票','出发日期','open',?)").run(NOW.toISOString());
    createSchedule(f.ledger, { name: '每周复盘', kind: 'cron', cron: '0 9 * * 1', at: null, prompt: '复盘', next_at: NOW.toISOString() }, NOW);
    await f.run();
    expect(f.blockOf('tasks')).toContain('重构账本导出');
    expect(f.blockOf('plans')).toContain('搬家清单');
    expect(f.blockOf('plans')).toContain('订搬家公司');
    expect(f.blockOf('waits')).toContain('订机票');
    expect(f.blockOf('waits')).toContain('出发日期');
    expect(f.blockOf('schedules')).toContain('每周复盘');
  });
});
