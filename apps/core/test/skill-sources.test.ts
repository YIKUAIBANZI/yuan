// 做成就起草：什么时候算做成了。交付后安静满半小时，或者主人提前点了收下。
import { expect, it } from 'vitest';
import { draftSkills, syncSkillCandidatesPrompt } from '../src/agent/skill-growth.ts';
import { finishedWork } from '../src/agent/skill-sources.ts';
import { signal } from '../src/feedback/index.ts';
import { memoryFixture } from './memory-fixture.ts';

const MIN = 60_000;

function setup() {
  const f = memoryFixture(); syncSkillCandidatesPrompt(f.ledger);
  const db = f.ledger.db;
  // 时间都按「交付后第几分钟」写。
  const t0 = Date.now() - 5 * 3600_000;
  const iso = (m: number) => new Date(t0 + m * MIN).toISOString();
  const episode = (id: string) => db.prepare("INSERT INTO episodes(id,title,status,lane,opened_at,first_inbound) VALUES(?,?,'open','work',?,'in-1')").run(id, `事 ${id}`, iso(-60));
  const ticket = (id: string, ep: string, minute: number, outcome: 'done' | 'failed' | 'cancelled' | null = 'done') =>
    db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id) VALUES (?,?,?,?,?,'{}',?,?,?)").run(id, id, id, outcome ? 'ended' : 'running', outcome, iso(minute), iso(minute), ep);
  const say = (ep: string, minute: number) => {
    const u = f.writer.user('话', 'thr-main'); f.ledger.recordUser(u);
    db.prepare('UPDATE inbound SET episode_id=?,created_at=? WHERE id=?').run(ep, iso(minute), u.event_id);
  };
  const accept = (ep: string, minute: number) => db.prepare("UPDATE episodes SET status='accepted',closed_at=? WHERE id=?").run(iso(minute), ep);
  /** 站在第 now 分钟看，哪几分钟做成的。 */
  const done = (now: number) => finishedWork(f.ledger, new Date(t0 - 30 * 86_400_000), new Date(t0 + now * MIN)).map((s) => (Date.parse(s.done_at) - t0) / MIN);
  return { f, db, iso, episode, ticket, say, accept, done };
}
const delivered = () => { const s = setup(); s.episode('a'); s.ticket('t1', 'a', 0); return s; };

it('交付后 29 分钟不算，31 分钟算', () => {
  const s = delivered();
  expect(s.done(29)).toEqual([]);
  expect(s.done(31)).toEqual([30]);
});

it('半小时里主人又说话，从那句重新数；安静过了再说话不往后挪', () => {
  const s = delivered();
  s.say('a', 10);
  expect(s.done(31)).toEqual([]);
  expect(s.done(41)).toEqual([40]);
  s.say('a', 200);
  expect(s.done(250)).toEqual([40]);
});

it('有轮次在跑就等它跑完', () => {
  const s = delivered();
  s.db.prepare("INSERT INTO turns(id,via,source,status,started_at,episode_id) VALUES('x','web','chat','running',?,'a')").run(s.iso(12));
  expect(s.done(100)).toEqual([]);
  s.db.prepare("UPDATE turns SET status='replied',ended_at=? WHERE id='x'").run(s.iso(50));
  expect(s.done(100)).toEqual([50]);
});

it('交付后主人不满意的不算；提前点了收下就是收下那一刻', () => {
  const s = delivered();
  s.accept('a', 5);
  expect(s.done(31)).toEqual([5]);
  const bad = delivered();
  signal(bad.f.ledger, { episodeId: 'a', targetKind: 'result', targetId: 't1', signal: 'reject', at: bad.iso(5) });
  expect(bad.done(100)).toEqual([]);
});

it('还有没做完或没做成的票不算，取消的不影响', () => {
  const running = delivered(); running.ticket('t2', 'a', 1, null);
  expect(running.done(100)).toEqual([]);
  const failed = delivered(); failed.ticket('t2', 'a', 1, 'failed');
  expect(failed.done(100)).toEqual([]);
  const cancelled = delivered(); cancelled.ticket('t2', 'a', 1, 'cancelled');
  expect(cancelled.done(100)).toEqual([30]);
});

it('没有票的事等收下', () => {
  const s = setup(); s.episode('a'); s.say('a', 0);
  expect(s.done(100)).toEqual([]);
  s.accept('a', 90);
  expect(s.done(100)).toEqual([90]);
});

it('起草过之后再点收下不起草第二遍；之后交付了新票才再起草', async () => {
  const s = delivered(); s.say('a', -10);
  let skew = 0;
  const draft = () => draftSkills({ ...s.f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(Date.now() + skew), signal: new AbortController().signal });
  const answer = () => s.f.fake.plan.push({ text: JSON.stringify({ candidates: [] }) });
  answer(); await draft();
  expect(s.f.fake.requests).toHaveLength(1);
  s.accept('a', 300);
  await draft();
  expect(s.f.fake.requests).toHaveLength(1);
  s.db.prepare("UPDATE episodes SET status='open',closed_at=NULL WHERE id='a'").run();
  s.ticket('t2', 'a', 310);
  skew = 120 * MIN; answer(); await draft();
  expect(s.f.fake.requests).toHaveLength(2);
});
