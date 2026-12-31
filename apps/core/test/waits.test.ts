import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { sweepEpisodes } from '../src/episodes/episodes.ts';
import { listWaits } from '../src/episodes/waits.ts';
import { computeForgetScope } from '../src/memory/forget.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const TRIP = '出发城市、出发日期、几个人、预算、想去哪';

type Step = { text?: string; toolCalls?: { name: string; arguments: Record<string, unknown> }[] };
type Wait = { id: string; episode_id: string; missing: string; due: string | null; status: string; snooze_until: string | null };

// 账本里各处的时间整体往前挪，等于时间过去了这么久。
const MOVED: Record<string, string[]> = {
  inbound: ['created_at'], turns: ['started_at', 'ended_at'], waits: ['asked_at', 'snooze_until', 'closed_at'], wait_mentions: ['at'],
  episodes: ['opened_at', 'closed_at'], attention_events: ['at'], feedback: ['at'], tickets: ['created_at', 'updated_at'],
};

function rig() {
  const f = yuanFixture();
  const db = f.ledger.db;
  const pass = (ms: number) => {
    for (const [table, columns] of Object.entries(MOVED)) for (const c of columns)
      for (const r of db.prepare(`SELECT rowid AS id,${c} AS v FROM ${table} WHERE ${c} IS NOT NULL`).all() as { id: number; v: string }[])
        db.prepare(`UPDATE ${table} SET ${c}=? WHERE rowid=?`).run(new Date(Date.parse(r.v) - ms).toISOString(), r.id);
  };
  const chat = async (text: string, ...steps: Step[]) => { f.fake.plan.push(...steps); f.say(text); await f.yuan.settled(); };
  const tick = async (text: string, ...steps: Step[]) => { f.fake.plan.push(...steps); f.tick('晨报', text); await f.yuan.settled(); };
  const ask = (missing: string, due?: string, about = '云南行程', id?: string): Step => ({ text: '先问几件事。', toolCalls: [{ name: 'wait_owner', arguments: { about, missing, ...(due && { due }), ...(id && { id }) } }] });
  const settle = (id: string, outcome: string, until?: string): Step => ({ toolCalls: [{ name: 'settle_wait', arguments: { id, outcome, ...(until && { until }) } }] });
  const listing: Step = { toolCalls: [{ name: 'list_waits', arguments: {} }] };
  const waits = () => db.prepare('SELECT id,episode_id,missing,due,status,snooze_until FROM waits ORDER BY rowid').all() as Wait[];
  const wait = () => waits().at(-1) as Wait;
  const request = (i: number) => f.body(i).messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  const lastRequest = () => request(f.fake.requests.length - 1);
  const toolResult = () => {
    const msgs = f.body(f.fake.requests.length - 1).messages.filter((m) => m.role === 'tool');
    const last = msgs.at(-1);
    return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
  };
  const feedback = () => db.prepare("SELECT target_id,signal,detail,episode_id FROM feedback WHERE target_kind='wait' ORDER BY id").all();
  const episode = (id: string) => (db.prepare('SELECT status FROM episodes WHERE id=?').get(id) as { status: string }).status;
  const card = (id: string) => (db.prepare('SELECT status FROM inbox_items WHERE id=?').get(`wait:${id}`) as { status: string } | undefined)?.status;
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = () => boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  return { ...f, db, pass, chat, tick, ask, settle, listing, waits, wait, request, lastRequest, toolResult, feedback, episode, card, client };
}

const localDay = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

describe('等回话', () => {
  it('问出口记一笔、看板出一行；主人聊别的它还在，晨报带一行；主人回了，元 resume，卡收起、记一条 resume', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP, '2027-01-01'), { text: '你回我这几样就开排。' });
    const w = r.wait();
    expect(w).toMatchObject({ missing: TRIP, due: '2027-01-01', status: 'open' });
    const first = (r.db.prepare('SELECT first_inbound FROM episodes WHERE id=?').get(w.episode_id) as { first_inbound: string }).first_inbound;
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait')).toMatchObject([{ id: `wait:${w.id}`, wait: { id: w.id, title: '云南行程', missing: TRIP, due: '2027-01-01', event_id: first } }]);
    expect(r.events.some((e) => e.type === 'inbox.added' && e.data.id === `wait:${w.id}`)).toBe(true);
    expect(r.request(0)).not.toContain('还在等他回话的事');

    // 主人没答，聊别的去了：这件事还在等，元这一轮看得到它。
    const other = r.fake.requests.length;
    await r.chat('今天中午吃什么好', { text: '吃面。' });
    expect(r.request(other)).toContain(`${w.id} · 云南行程 · 缺：${TRIP}`);
    expect(r.wait().status).toBe('open');
    expect(r.card(w.id)).toBe('open');
    // 第二天晨报带了一行。
    r.pass(18 * HOUR);
    await r.tick('晨报', r.listing, { text: '云南那趟还差出发城市和日期，告诉我就接着排。' });
    expect(r.toolResult()).toContain(TRIP);
    expect(r.db.prepare('SELECT COUNT(*) AS n FROM wait_mentions WHERE wait_id=?').get(w.id)).toEqual({ n: 1 });

    const before = r.fake.requests.length;
    await r.chat('杭州出发，1 月 2 号走，三个人，八千块，想去昆明和大理', r.settle(w.id, 'resume'), { text: '好，按这个排。' });
    expect(r.request(before)).toContain('还在等他回话的事');
    expect(r.request(before)).toContain(`${w.id} · 云南行程 · 缺：${TRIP}`);
    expect(r.wait().status).toBe('resumed');
    expect(r.card(w.id)).toBe('resolved');
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait')).toEqual([]);
    expect(r.feedback()).toEqual([{ target_id: w.id, signal: 'resume', detail: null, episode_id: w.episode_id }]);
    expect(r.lastRequest()).toContain('"ok":true');
    expect(r.events.some((e) => e.type === 'inbox.resolved' && e.data.id === `wait:${w.id}`)).toBe(true);
  });

  it('晨报、收尾最多提两次；都没回就不再列', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const w = r.wait();
    for (let i = 0; i < 2; i++) {
      r.pass(21 * HOUR);
      const at = r.fake.requests.length;
      await r.tick('晨报', r.listing, { text: '云南那趟还差出发城市。' });
      expect(r.request(at)).not.toContain('还在等他回话的事');
      expect(r.toolResult()).toContain(w.id);
    }
    r.pass(21 * HOUR);
    await r.tick('收尾', r.listing, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain('没有等回话的事');
    expect(r.wait().status).toBe('open');
  });

  it('刚问不到 3 小时不列；NO_REPLY 那轮不算提过；提过不到 20 小时不再列', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const w = r.wait();
    r.pass(2 * HOUR);
    await r.tick('晨报', r.listing, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain('没有等回话的事');
    r.pass(2 * HOUR);
    await r.tick('晨报', r.listing, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain(w.id);
    r.pass(HOUR);
    await r.tick('晨报', r.listing, { text: '云南那趟还差出发城市。' });
    expect(r.toolResult()).toContain(w.id);
    expect(r.toolResult()).toContain('"mentioned":0');
    r.pass(10 * HOUR);
    await r.tick('收尾', r.listing, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain('没有等回话的事');
    r.pass(11 * HOUR);
    await r.tick('晨报', r.listing, { text: '云南那趟还差出发城市。' });
    expect(r.toolResult()).toContain('"mentioned":1');
  });

  it('闲置七天：等着回话的那件事关成 timeout、不算沉默接受；对照组没在等的照常 accepted', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const w = r.wait();
    r.pass(3 * HOUR);
    await r.chat('今天上海天气怎么样', { text: '晴，二十度。' });
    const other = (r.db.prepare("SELECT id FROM episodes WHERE id!=?").get(w.episode_id) as { id: string }).id;
    sweepEpisodes(r.ledger, new Date(Date.now() + 7 * DAY + HOUR));
    expect(r.episode(w.episode_id)).toBe('timeout');
    expect(r.wait().status).toBe('expired');
    expect(r.card(w.id)).toBe('resolved');
    expect(r.episode(other)).toBe('accepted');
    expect(r.db.prepare("SELECT episode_id,detail FROM feedback WHERE signal='accept'").all()).toEqual([{ episode_id: other, detail: 'silent' }]);
  });

  it('主人说不做了：元 drop，没任务的这件事关成 abandoned；看板上点「不做了」也一样，第二次点回 404', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const a = r.wait();
    await r.chat('算了，云南不去了', r.settle(a.id, 'drop'), { text: '好，不排了。' });
    expect(r.wait().status).toBe('dropped');
    expect(r.episode(a.episode_id)).toBe('abandoned');
    expect(r.card(a.id)).toBe('resolved');
    expect(r.feedback()).toEqual([{ target_id: a.id, signal: 'cancel', detail: null, episode_id: a.episode_id }]);

    r.pass(3 * HOUR);
    await r.chat('帮我挑一台显示器', r.ask('预算、尺寸、接口'), { text: '等你回。' });
    const b = r.wait();
    const client = await r.client();
    const res = await client(`/api/waits/${b.id}/drop`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(r.wait().status).toBe('dropped');
    expect(r.episode(b.episode_id)).toBe('abandoned');
    expect(r.db.prepare("SELECT episode_id,kind,via,ref FROM attention_events WHERE kind='confirm'").all()).toEqual([{ episode_id: b.episode_id, kind: 'confirm', via: 'web', ref: b.id }]);
    const again = await client(`/api/waits/${b.id}/drop`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: '这件事已经不在等了' });
  });

  it('先放着：到他说的那天之前不提、不进看板、不因闲置关掉；到日子回到看板。看板上点「先放着」是七天', async () => {
    const r = rig();
    const tz = r.config.timezone;
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const a = r.wait();
    const day = localDay(new Date(Date.now() + 10 * DAY), tz);
    await r.chat('先放着，下个月再说', r.settle(a.id, 'later', day), { text: '好，到时候再提。' });
    expect(r.wait()).toMatchObject({ status: 'open', snooze_until: new Date(`${day}T00:00:00+08:00`).toISOString() });
    expect(r.feedback()).toEqual([{ target_id: a.id, signal: 'defer', detail: day, episode_id: a.episode_id }]);
    expect(r.card(a.id)).toBe('resolved');
    r.pass(4 * HOUR);
    await r.tick('晨报', r.listing, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain('没有等回话的事');
    sweepEpisodes(r.ledger, new Date(Date.now() + 8 * DAY));
    expect(r.episode(a.episode_id)).toBe('open');
    expect(r.card(a.id)).toBe('resolved');
    sweepEpisodes(r.ledger, new Date(Date.now() + 11 * DAY));
    expect(r.episode(a.episode_id)).toBe('open');
    expect(r.card(a.id)).toBe('open');

    r.pass(3 * HOUR);
    await r.chat('帮我挑一台显示器', r.ask('预算、尺寸、接口'), { text: '等你回。' });
    const b = r.wait();
    const client = await r.client();
    const res = await client(`/api/waits/${b.id}/later`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(res.status).toBe(200);
    const snooze = Date.parse(r.wait().snooze_until as string);
    expect(Math.abs(snooze - (Date.now() + 7 * DAY))).toBeLessThan(60_000);
    expect(r.feedback().at(-1)).toEqual({ target_id: b.id, signal: 'defer', detail: localDay(new Date(snooze), tz), episode_id: b.episode_id });
    expect(r.card(b.id)).toBe('resolved');
  });

  it('点了「不做了」「先放着」能撤回：卡和这件事都回来，那一下的反馈不留；撤第二次回 409', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask(TRIP), { text: '等你回。' });
    const w = r.wait(); const client = await r.client();
    const press = (verb: string) => client(`/api/waits/${w.id}/${verb}`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    for (const verb of ['drop', 'later']) {
      expect((await press(verb)).status).toBe(200);
      expect(r.card(w.id)).toBe('resolved');
      const back = await press('restore');
      expect(back.status).toBe(200);
      expect(await back.json()).toEqual({ ok: true });
      expect(r.wait()).toMatchObject({ status: 'open', snooze_until: null });
      expect(r.episode(w.episode_id)).toBe('open');
      expect(r.card(w.id)).toBe('open');
      expect(r.feedback()).toEqual([]);
    }
    expect((await press('restore')).status).toBe(409);
  });

  it('列表：有期限的在前、近的在前，其余问得早的在前；聊天轮看全部且不记提及', async () => {
    const r = rig();
    await r.chat('帮我挑一台显示器', r.ask('预算、尺寸', undefined, '挑显示器'), { text: '等你回。' });
    r.pass(3 * HOUR);
    await r.chat('帮我订明年的年会场地', r.ask('人数、城市', '2027-03-01', '年会场地'), { text: '等你回。' });
    r.pass(3 * HOUR);
    await r.chat('帮我规划去云南玩', r.ask(TRIP, '2027-01-01'), { text: '等你回。' });
    r.pass(3 * HOUR);
    await r.chat('帮我写个周报', { text: '好。' });
    const turn = (r.db.prepare("SELECT id FROM turns ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
    const list = listWaits(r.ledger, { turnId: turn, now: new Date(), timezone: r.config.timezone });
    expect(list.map((w) => w.title)).toEqual(['云南行程', '年会场地', '挑显示器']);
    expect(list[0]).toMatchObject({ said: '帮我规划去云南玩', missing: TRIP, waited: '3 小时', due: '2027-01-01', mentioned: 0 });
    expect(list[2]).not.toHaveProperty('days_left');
    expect(r.db.prepare('SELECT COUNT(*) AS n FROM wait_mentions').get()).toEqual({ n: 0 });
  });

  it('接着聊的同一段里交代了两件事：各记各的，各回到各自那句话；回了一部分带 id 再问，只换缺什么', async () => {
    const r = rig();
    const trip = r.say('帮我规划去云南玩'); r.fake.plan.push(r.ask(TRIP), { text: '等你回。' }); await r.yuan.settled();
    const monitor = r.say('再帮我挑一台显示器'); r.fake.plan.push(r.ask('预算、尺寸', undefined, '挑显示器'), { text: '等你回。' }); await r.yuan.settled();
    const [a, b] = r.waits() as [Wait, Wait];
    expect(a.episode_id).toBe(b.episode_id);
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait').map((i) => i.wait)).toMatchObject([
      { id: a.id, title: '云南行程', missing: TRIP, event_id: trip.event_id }, { id: b.id, title: '挑显示器', missing: '预算、尺寸', event_id: monitor.event_id }]);

    await r.chat('云南那个，杭州出发，三个人', r.ask('出发日期、预算', undefined, '云南行程', a.id), { text: '还差两样。' });
    expect(r.waits()).toHaveLength(2);
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait').map((i) => i.wait)).toMatchObject([
      { id: a.id, title: '云南行程', missing: '出发日期、预算', event_id: trip.event_id }, { id: b.id, missing: '预算、尺寸' }]);
    // 不做了其中一件：另一件还在等，这一段不关。
    await r.chat('显示器不买了', r.settle(b.id, 'drop'), { text: '好。' });
    expect(r.episode(a.episode_id)).toBe('open');
    expect(r.waits().map((w) => w.status)).toEqual(['open', 'dropped']);
  });

  it('主人一句话交代两件事：同一轮问两次，各记各的，各一张卡；同一轮里同一件再问只换缺什么', async () => {
    const r = rig();
    const call = (about: string, missing: string) => ({ name: 'wait_owner', arguments: { about, missing } });
    const said = r.say('帮我准备 周四面试，再研究一下感官石');
    r.fake.plan.push({ text: '先问几件事。', toolCalls: [call('周四面试准备', '面试岗位、什么时候面'), call('感官石研究', '想研究哪方面')] }, { text: '等你回。' });
    await r.yuan.settled();
    expect(r.waits().map((w) => [w.status, w.missing])).toEqual([['open', '面试岗位、什么时候面'], ['open', '想研究哪方面']]);
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait').map((i) => i.wait)).toMatchObject([
      { title: '周四面试准备', missing: '面试岗位、什么时候面', event_id: said.event_id },
      { title: '感官石研究', missing: '想研究哪方面', event_id: said.event_id }]);
  });

  it('同一轮里同一件事问了两次：还是一条，缺什么是后一次的', async () => {
    const r = rig();
    const call = (about: string, missing: string) => ({ name: 'wait_owner', arguments: { about, missing } });
    r.say('帮我准备 周四面试，再研究一下感官石');
    r.fake.plan.push({ toolCalls: [call('周四面试准备', '面试岗位'), call('感官石研究', '想研究哪方面'), call('周四面试准备', '面试岗位、什么时候面')] }, { text: '等你回。' });
    await r.yuan.settled();
    expect(r.waits().map((w) => [w.status, w.missing])).toEqual([['open', '面试岗位、什么时候面'], ['open', '想研究哪方面']]);
    expect(listInbox(r.ledger).filter((i) => i.kind === 'wait')).toHaveLength(2);
  });

  it('定时轮里调 wait_owner 记不了', async () => {
    const r = rig();
    await r.tick('晨报', { toolCalls: [{ name: 'wait_owner', arguments: { about: '云南行程', missing: '出发城市' } }] }, { text: 'NO_REPLY' });
    expect(r.toolResult()).toContain('这一轮没有主人的话，记不了');
    expect(r.waits()).toEqual([]);
  });

  it('0035 迁移：0034 的账本升上来，老反馈原样保留，能记 wait 的 resume', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-'));
    const root = new URL('../migrations/', import.meta.url);
    const old = new Database(join(dir, 'ledger.db'));
    for (const f of readdirSync(root).filter((n) => /^\d+.*\.sql$/.test(n) && Number.parseInt(n, 10) <= 34).sort()) old.exec(readFileSync(new URL(f, root), 'utf8'));
    old.pragma('user_version = 34');
    old.prepare("INSERT INTO feedback (episode_id,target_kind,target_id,signal,detail,at) VALUES ('ep-1','reply','turn-1','accept','silent','2026-11-01T00:00:00.000Z')").run();
    old.close();
    const ledger = new Ledger(dir);
    expect(ledger.db.prepare('SELECT episode_id,target_kind,target_id,signal,detail,at FROM feedback').all()).toEqual([{ episode_id: 'ep-1', target_kind: 'reply', target_id: 'turn-1', signal: 'accept', detail: 'silent', at: '2026-11-01T00:00:00.000Z' }]);
    ledger.db.prepare("INSERT INTO feedback (episode_id,target_kind,target_id,signal,at) VALUES ('ep-1','wait','wt-1','resume','2026-11-02T00:00:00.000Z')").run();
    expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM waits').get()).toEqual({ n: 0 });
    ledger.close();
  });

  it('忘掉：关键词命中等回话里缺的那句', async () => {
    const r = rig();
    await r.chat('帮我规划去云南玩', r.ask('想不想去香格里拉、几个人'), { text: '等你回。' });
    const scope = computeForgetScope(r.dataDir, r.ledger, ['香格里拉'], null);
    expect(scope.ledger_rows.filter((row) => row.table === 'waits')).toMatchObject([{ columns: ['missing'] }]);
  });
});
