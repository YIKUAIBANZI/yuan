import { afterAll, expect, test } from 'vitest';
import { openBriefs } from '../../src/agent/intent.ts';
import { assignEpisode, recordAttention, recordView, sweepEpisodes } from '../../src/episodes/episodes.ts';
import { listWaits, openWait, settleWait } from '../../src/episodes/waits.ts';
import { report } from '../../src/metrics/report.ts';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
/** 同一个时刻换一种带偏移的写法。 */
const zoned = (ms: number, hours: number) => `${iso(ms + hours * 3_600_000).slice(0, -1)}${hours < 0 ? '-' : '+'}${String(Math.abs(hours)).padStart(2, '0')}:00`;

const b = bare();
afterAll(() => { b.close(); });

function chat(id: string, at: string, body = 'x', turn?: string) {
  b.run("INSERT INTO inbound(id,source,body,created_at,turn_id) VALUES(?,'chat',?,?,?)", id, body, at, turn ?? null);
  return assignEpisode(b.ledger, id);
}
const turnRow = (id: string, source: string, episode: string | null, at: string, status = 'replied') =>
  b.run('INSERT INTO turns(id,via,source,status,started_at,ended_at,episode_id) VALUES(?,?,?,?,?,?,?)', id, 'web', source, status, at, at, episode);
const statusOf = (id: string) => (b.all<{ status: string }>('SELECT status FROM episodes WHERE id=?', id)[0] as { status: string }).status;

test('只要有票没走完或还在等主人回话，这件事就不会记成接受；问题回了该收的照收', () => {
  const KINDS = [['open', null, false], ['running', null, false], ['waiting_user', null, false], ['ended', 'done', false], ['ended', 'done', true], ['ended', 'cancelled', false], ['ended', 'failed', false]] as const;
  const lists: (typeof KINDS)[number][][] = [[]];
  for (let n = 0, last = lists.slice(); n < 3; n++) { last = last.flatMap((l) => KINDS.map((k) => [...l, k])); lists.push(...last); }
  let guarded = 0; let accepted = 0; let held = 0; let released = 0;
  const total = everyOne(product(lists, [false, true], [1, 8, 30], [false, true]), ([tickets, waiting, days, complained]) => b.scratch(() => {
    const at = iso(NOW);
    b.run("INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES('ep','t','open',?,'m')", at);
    turnRow('turn', 'chat', 'ep', at);
    tickets.forEach(([status, outcome, ok], i) => b.run("INSERT INTO tickets(id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id,accepted_at) VALUES(?,'t','g',?,?,'{}',?,?,'ep',?)", `tk${i}`, status, outcome, at, at, ok ? at : null));
    if (waiting) b.run("INSERT INTO waits(id,episode_id,inbound_id,turn_id,title,missing,status,asked_at) VALUES('w','ep','m','turn','t','m','open',?)", at);
    if (complained) b.run("INSERT INTO feedback(episode_id,target_kind,target_id,signal,at) VALUES('ep','ticket','tk0','reject',?)", iso(NOW + 1));
    sweepEpisodes(b.ledger, new Date(NOW + days * DAY));
    const silent = b.all("SELECT 1 FROM feedback WHERE signal='accept'").length;
    const unfinished = tickets.some(([status]) => status !== 'ended') || waiting;
    if (unfinished) { guarded++; expect([statusOf('ep') === 'accepted', silent]).toEqual([false, 0]); }
    if (statusOf('ep') === 'accepted') accepted++;
    // 反方向：票全收下了、或全没交就取消了，没有在等的问题就当场收；有问题就开着等，满七天才按超时收。
    const taken = tickets.length > 0 && tickets.every(([, , ok]) => ok);
    const dropped = !tickets.some(([, outcome]) => outcome === 'done') && tickets.some(([, outcome]) => outcome === 'cancelled') && tickets.every(([status]) => status === 'ended');
    const due = taken ? 'accepted' : dropped ? 'abandoned' : null;
    if (waiting) {
      expect(statusOf('ep')).toBe(days >= 7 ? 'timeout' : 'open');
      if (days >= 7) return;
      held++;
      b.run("UPDATE waits SET status='dropped' WHERE id='w'");
      sweepEpisodes(b.ledger, new Date(NOW + days * DAY));
    }
    if (due) { expect(statusOf('ep')).toBe(due); if (waiting) released++; }
  }));
  expect(total).toBe(400 * 2 * 3 * 2);
  expect(guarded).toBeGreaterThan(3000);
  expect(accepted).toBeGreaterThan(20);
  expect(held).toBeGreaterThan(500);
  expect(released).toBeGreaterThan(20);
});

test('问主人的事还开着就不记成接受：一张已收下的票加一个没回的问题，一小时内就被关成接受、问题作废', () => b.scratch(() => {
  const at = iso(NOW);
  const ep = chat('m', at, '收下，再帮我订票', 'turn');
  turnRow('turn', 'chat', ep, at);
  b.run("INSERT INTO tickets(id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id,accepted_at) VALUES('tk','t','g','ended','done','{}',?,?,?,?)", at, at, ep, at);
  openWait(b.ledger, { turnId: 'turn', title: '订票', missing: '哪天', now: new Date(NOW) });
  sweepEpisodes(b.ledger, new Date(NOW + 3_600_000));
  expect([statusOf(ep), b.all<{ status: string }>('SELECT status FROM waits')[0]?.status]).toEqual(['open', 'open']);
}));

const clock = (d: Draw) => d.pick([1, 3, 4, 19, 21, 25, 90, 200]) * 3_600_000;

test('问出去没收掉的事挡住接受，定时提醒每件至多两次且隔一天左右', async () => {
  let held = 0; let mentioned = 0; let twice = 0;
  await forAll((d) => d.list((x) => ({ op: x.pick(['ask', 'again', 'later', 'drop', 'resume', 'tick', 'tick', 'tick'] as const), n: x.int(0, 3), wait: clock(x) }), 3, 12), (steps) => b.scratch(() => {
    let now = NOW; let seq = 0;
    const said = new Map<string, number[]>();
    const ep = chat('m0', iso(now), '帮我办', 'turn0');
    turnRow('turn0', 'chat', ep, iso(now));
    b.run("INSERT INTO tickets(id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id) VALUES('tk','t','g','ended','done','{}',?,?,?)", iso(now), iso(now), ep);
    for (const s of steps) {
      now += s.wait; seq++;
      const open = b.all<{ id: string; title: string }>("SELECT id,title FROM waits WHERE status='open' ORDER BY rowid");
      const target = open[s.n % (open.length || 1)];
      if (s.op === 'ask' || (s.op === 'again' && target)) {
        const id = openWait(b.ledger, { turnId: 'turn0', title: `事${s.n}`, missing: `缺${seq}`, ...(s.op === 'again' && { id: (target as { id: string }).id }), now: new Date(now) });
        if (id) said.set(id, []);
      } else if (s.op !== 'tick' && target) {
        settleWait(b.ledger, { id: target.id, outcome: s.op as 'later' | 'drop' | 'resume', timezone: 'Asia/Shanghai', now: new Date(now) });
        if (s.op === 'later') said.set(target.id, []);
      } else if (s.op === 'tick') {
        const turnId = `sch${seq}`;
        turnRow(turnId, 'schedule', null, iso(now));
        for (const item of listWaits(b.ledger, { turnId, now: new Date(now), timezone: 'Asia/Shanghai' })) {
          const times = said.get(item.id) as number[];
          times.push(now); mentioned++;
          if (times.length === 2) twice++;
          expect(times.length).toBeLessThanOrEqual(2);
          if (times.length > 1) expect(now - (times.at(-2) as number)).toBeGreaterThanOrEqual(20 * 3_600_000);
        }
      }
      sweepEpisodes(b.ledger, new Date(now));
      if (b.all("SELECT 1 FROM waits WHERE status='open'").length) { held++; expect(statusOf(ep)).not.toBe('accepted'); }
    }
  }), { runs: 150 });
  expect(held).toBeGreaterThan(100);
  expect(mentioned).toBeGreaterThan(20);
  expect(twice).toBeGreaterThan(3);
});

test('同一句话里不同标题各开一张卡，同标题只更新缺什么', async () => {
  let merged = 0; let split = 0;
  await forAll((d) => d.list((x) => ({ said: x.int(0, 2), title: x.pick(['订票', '订酒店', '订 票']), missing: x.pick(['日期', '人数', '预算']) }), 1, 10), (calls) => b.scratch(() => {
    for (const n of [0, 1, 2]) { turnRow(`t${n}`, 'chat', chat(`m${n}`, iso(NOW + n), 'x', `t${n}`), iso(NOW)); }
    const want = new Map<string, string>();
    for (const c of calls) {
      openWait(b.ledger, { turnId: `t${c.said}`, title: c.title, missing: c.missing, now: new Date(NOW) });
      const key = `m${c.said}|${c.title}`;
      if (want.has(key)) merged++;
      want.set(key, c.missing);
    }
    if (new Set(calls.map((c) => c.said)).size < want.size) split++;
    const rows = b.all<{ inbound_id: string; title: string; missing: string }>("SELECT w.inbound_id,w.title,w.missing FROM waits w JOIN inbox_items i ON i.ref_id=w.id AND i.kind='wait' AND i.status='open' WHERE w.status='open'");
    expect(rows.map((r) => [`${r.inbound_id}|${r.title}`, r.missing]).sort()).toEqual([...want].sort());
  }), { runs: 120 });
  expect(merged).toBeGreaterThan(30);
  expect(split).toBeGreaterThan(30);
});

const offset = (d: Draw) => d.int(-12, 14);

test('时间写成哪个时区偏移都不影响分段、区间统计、先后比较和到期', async () => {
  let gaps = 0; let kept = 0; let closed = 0; let seen = 0; let refused = 0;
  await forAll((d) => ({
    messages: d.list((x) => ({ after: x.pick([60_000, 3_600_000, 3 * 3_600_000, DAY]), offset: offset(x) }), 2, 7),
    cut: d.int(0, 6), side: d.pick([-1000, 1000]), idle: d.pick([-1000, 1000]), view: { at: d.pick([-DAY, -1000, 1000, DAY]), offset: offset(d) }, one: offset(d),
  }), (c) => {
    b.scratch(() => {
      let now = NOW;
      const times: number[] = []; const eps: string[] = [];
      for (const [i, m] of c.messages.entries()) {
        now += m.after; times.push(now);
        eps.push(chat(`m${i}`, zoned(now, m.offset)));
        recordAttention(b.ledger, { episodeId: eps[i] as string, kind: 'type', units: 1, via: 'web', at: zoned(now, m.offset) });
        if (i && m.after >= 2 * 3_600_000) gaps++;
        expect(eps[i] === eps[i - 1]).toBe(i > 0 && m.after < 2 * 3_600_000);
      }
      const cut = (times[c.cut % times.length] as number) + c.side;
      expect(report(b.ledger, new Date(NOW - DAY), new Date(cut)).attention_type ?? 0).toBe(times.filter((t) => t < cut).length);
      const at = (times[0] as number) + c.view.at;
      turnRow('seen', 'chat', eps[0] as string, zoned(at, c.view.offset));
      const counted = recordView(b.ledger, 'seen', 5);
      expect(counted).toBe(at >= (times[0] as number));
      if (counted) seen++; else refused++;
      // 只看来话那几条：刚记下的阅读时间是真实时钟。
      b.run("DELETE FROM attention_events WHERE kind='view'");
      b.run("DELETE FROM turns WHERE id='seen'");
      const last = new Map(eps.map((e, i) => [e, times[i] as number]));
      const sweepAt = Math.min(...last.values()) + 7 * DAY + c.idle;
      sweepEpisodes(b.ledger, new Date(sweepAt));
      for (const [ep, t] of last) {
        const due = sweepAt - t >= 7 * DAY;
        expect(statusOf(ep) === 'open').toBe(!due);
        if (due) closed++; else kept++;
      }
    });
    // 一台机器只有一个时区：同一本账里的来话同一种写法，和 UTC 的开段时间混着比。
    b.scratch(() => {
      let now = NOW;
      const last = new Map<string, number>();
      for (const [i, m] of c.messages.entries()) { now += m.after; last.set(chat(`m${i}`, zoned(now, c.one)), now); }
      expect(openBriefs(b.ledger, null).map((e) => [e.id, Date.parse(e.lastAt)])).toEqual([...last].sort((x, y) => y[1] - x[1]).slice(0, 5));
    });
  }, { runs: 120 });
  for (const n of [gaps, kept, closed, seen, refused]) expect(n).toBeGreaterThan(20);
});
