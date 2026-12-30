import { afterEach, expect, it, vi } from 'vitest';
import { acceptInput } from '../../src/agent/input.ts';
import { insertConv } from '../../src/conversations/store.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll } from './kit.ts';

afterEach(() => { vi.useRealTimers(); });
const NOTICE = '大脑额度满了或暂时掉线了，消息我留着，接上就回。';
type Op = 'main' | 'side' | 'break' | 'heal' | 'tick' | 'restart' | 'again';

it('任意掉线、恢复、发话、重启的先后：恢复后不用再说话每条积压恰好回一次，每个对话每段中断只通知一次', async () => {
  const seen = { outages: 0, piled: 0, restartedWaiting: 0, bothConvs: 0, secondOutage: 0 };
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const claude = new ScriptedBrain('claude', () => '答');
  const f = yuanFixture({ brains: { claude }, ackJudge: null, voiceModel: null });
  await f.yuan.close();
  await forAll((d) => d.list((x) => x.pick<Op>(['main', 'main', 'side', 'side', 'break', 'break', 'heal', 'tick', 'restart', 'again']), 2, 9), async (ops) => {
    claude.mode = 'ok';
    const first = new Ledger(f.dataDir);
    let ledger = first; let yuan = f.open({ ledger, brains: { claude } });
    yuan.chain.setChain(['claude']);
    const before = { replies: f.replies().length, sends: f.sends().length };
    const side = insertConv(f.ledger.db, { kind: 'side', parent: 'main', title: '旁', at: new Date().toISOString() });
    const waiting = () => ledger.db.prepare("SELECT COALESCE(conv,'main') AS conv, id FROM inbound WHERE source='chat' AND processed=0").all() as { conv: string; id: string }[];
    const asked: string[] = []; const notices: Record<string, number> = { main: 0, [side.id]: 0 };
    const convOf = new Map<string, string>();
    // 「又掉一次」= 恢复、答清、再掉线发话。
    for (const op of ['break', ...ops.flatMap((o): Op[] => o === 'again' ? ['heal', 'tick', 'break', 'main'] : [o])] as Op[]) {
      if (op === 'break') claude.mode = 'rate_limit';
      else if (op === 'heal') claude.mode = 'ok';
      else if (op === 'tick') await vi.advanceTimersByTimeAsync(30_000);
      else if (op === 'restart') {
        await yuan.close();
        if (waiting().length) seen.restartedWaiting++;
        ledger.close(); ledger = new Ledger(f.dataDir); yuan = f.open({ ledger, brains: { claude } });
        await yuan.recoverInterrupted(); yuan.kick();
      } else {
        const conv = op === 'main' ? 'main' : side.id;
        const had = waiting().filter((w) => w.conv === conv).length;
        if (claude.mode !== 'ok') {
          if (!had) { notices[conv] = (notices[conv] ?? 0) + 1; seen.outages++; if ((notices[conv] ?? 0) > 1) seen.secondOutage++; } else seen.piled++;
        }
        const e = acceptInput({ writer: f.writer, ledger, yuan }, { source: 'chat', via: 'telegram', text: `话${asked.length}`, ...(op === 'side' && { conv: side.id }) });
        asked.push(e.event_id); convOf.set(e.event_id, conv);
      }
      await yuan.settled();
      if (new Set(waiting().map((w) => w.conv)).size > 1) seen.bothConvs++;
    }
    // 只恢复、只等定时器，不再发话。
    claude.mode = 'ok';
    await vi.advanceTimersByTimeAsync(30_000); await yuan.settled();
    const answered = f.replies().slice(before.replies).flatMap((r) => (r as { inbound_ids: string[] }).inbound_ids);
    expect([...answered].sort()).toEqual([...asked].sort());
    expect(waiting()).toEqual([]);
    const told: Record<string, number> = { main: 0, [side.id]: 0 };
    for (const s of f.sends().slice(before.sends).filter((x) => x.text === NOTICE)) {
      const conv = convOf.get(String(s.turn_id).replace(/^turn-/, '')) as string;
      told[conv] = (told[conv] ?? 0) + 1;
    }
    expect(told).toEqual(notices);
    await yuan.close(); ledger.close();
  }, { runs: 22 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
});
