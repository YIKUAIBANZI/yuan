import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acceptInput } from '../../src/agent/input.ts';
import { insertConv } from '../../src/conversations/store.ts';
import { assignEpisode, sweepEpisodes } from '../../src/episodes/episodes.ts';
import { openWait, restoreWait, settleWait, sweepWaits } from '../../src/episodes/waits.ts';
import { acceptTicket } from '../../src/ledger/accept.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { forAll } from './kit.ts';

let dir: string; let ledger: Ledger; let writer: MemoryWriter; let now: Date;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-prop-episodes-')); ledger = new Ledger(dir);
  writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai' }); now = new Date();
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const say = (text: string, conv?: string) => acceptInput({ writer, ledger, yuan: { kick: () => undefined } }, { source: 'chat', via: 'web', text, ...(conv && { conv }) }).event_id;
const episodeOf = (inbound: string) => (ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?').get(inbound) as { episode_id: string | null }).episode_id as string;
const status = (table: 'episodes' | 'waits', id: string) => (ledger.db.prepare(`SELECT status FROM ${table} WHERE id=?`).get(id) as { status: string }).status;
function ask(title: string, inbound: string): string {
  const turnId = `turn-${inbound}`;
  ledger.db.prepare("INSERT OR IGNORE INTO turns (id,via,source,status,started_at,episode_id) VALUES (?,'web','chat','replied',?,?)").run(turnId, now.toISOString(), episodeOf(inbound));
  ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?').run(turnId, inbound);
  const id = openWait(ledger, { turnId, title, missing: '日期', now });
  expect(id).not.toBeNull();
  return id as string;
}

it.fails('撤回不做了以后这件事重新开着且下一拍不收掉它', () => {
  const msg = say('订机票和酒店'); const episode = episodeOf(msg);
  const a = ask('机票', msg); const b = ask('酒店', msg);
  const drop = (id: string, at: number) => settleWait(ledger, { id, outcome: 'drop', timezone: 'Asia/Shanghai', now: new Date(now.getTime() + at) });
  expect([drop(a, 1000), drop(b, 2000)]).toEqual([true, true]);
  expect(status('episodes', episode)).toBe('abandoned');
  expect(restoreWait(ledger, a)).toBe(true);
  const restored = { episode: status('episodes', episode), wait: status('waits', a) };
  sweepWaits(ledger, new Date(now.getTime() + 3000));
  expect({ ...restored, after: status('waits', a) }).toEqual({ episode: 'open', wait: 'open', after: 'open' });
});

function ticketAnd(end: (tickets: Tickets, id: string) => void) {
  const msg = say('整理资料'); const episode = episodeOf(msg);
  const tickets = new Tickets(ledger);
  const t = tickets.dispatch('d1', { title: '整理', goal: '整理', repo: dir, worker: 'codex', threadId: 'thr-main', nodeId: 'mac' }).id;
  ledger.db.prepare('UPDATE tickets SET episode_id=? WHERE id=?').run(episode, t);
  end(tickets, t);
  const wait = ask('还要问的', msg);
  sweepEpisodes(ledger, new Date(now.getTime() + 60_000));
  return status('waits', wait);
}

it('任务验收了也不收掉还在等主人回话的事', () => {
  expect(ticketAnd((tickets, id) => {
    tickets.setState(id, 'ended', 'done');
    expect(acceptTicket(ledger, id, 'board', now.toISOString())).toBe(true);
  })).toBe('open');
});

it('任务取消了也不收掉还在等主人回话的事', () => {
  expect(ticketAnd((tickets, id) => { tickets.setState(id, 'ended', 'cancelled'); })).toBe('open');
});

it('主线归事只看主线上一句不受旁聊影响', () => {
  const yesterday = say('聊旅行');
  ledger.db.prepare('UPDATE inbound SET created_at=? WHERE id=?').run(new Date(Date.now() - 24 * 3_600_000).toISOString(), yesterday);
  const conv = insertConv(ledger.db, { kind: 'side', parent: null, at: now.toISOString() }).id;
  const side = say('旁聊里问一句', conv);
  expect(ledger.db.prepare('SELECT conv,episode_id FROM inbound WHERE id=?').get(side)).toEqual({ conv, episode_id: null });
  const fresh = say('帮我看下报税');
  expect(episodeOf(fresh)).toBe(`ep-${fresh}`);
});

it('主线、旁聊、专岗对话怎么交错，接着聊只看自己这条对话的上一句', async () => {
  let joined = 0; let opened = 0; let crossed = 0; let n = 0;
  const convs = [null, insertConv(ledger.db, { kind: 'side', parent: null, at: now.toISOString() }).id, insertConv(ledger.db, { kind: 'side', parent: null, at: now.toISOString() }).id];
  await forAll((d) => d.list((x) => ({ conv: x.int(0, 2), gap: x.pick([60_000, 3_600_000, 3 * 3_600_000, 26 * 3_600_000]) }), 2, 8), (messages) => {
    ledger.db.exec('SAVEPOINT run');
    try {
      let at = now.getTime() - 30 * 24 * 3_600_000; let before: number | undefined;
      const last = new Map<number, { at: number; episode: string }>();
      for (const m of messages) {
        at += m.gap;
        const id = `msg-${++n}`;
        ledger.db.prepare("INSERT INTO inbound(id,source,body,created_at,conv) VALUES(?,'chat','x',?,?)").run(id, new Date(at).toISOString(), convs[m.conv]);
        const episode = assignEpisode(ledger, id) as string;
        const prev = last.get(m.conv);
        if (prev && at - prev.at < 2 * 3_600_000) { expect(episode).toBe(prev.episode); joined++; if (before !== m.conv) crossed++; }
        else { expect(episode).toBe(`ep-${id}`); opened++; }
        last.set(m.conv, { at, episode }); before = m.conv;
      }
    } finally { ledger.db.exec('ROLLBACK TO run'); ledger.db.exec('RELEASE run'); }
  }, { runs: 150 });
  for (const count of [joined, opened, crossed]) expect(count).toBeGreaterThan(20);
});
