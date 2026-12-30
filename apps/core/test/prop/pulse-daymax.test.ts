import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { DAY_MAX } from '../../src/pulse/store.ts';
import { startPulse, type PulseRun } from '../../src/pulse/pulse.ts';
import { NoSearchKey } from '../../src/agent/hands/search.ts';
import type { TurnEnd } from '../../src/agent/types.ts';

const opened: { stop(): void; ledger: Ledger }[] = [];
afterEach(() => { for (const o of opened.splice(0)) { o.stop(); o.ledger.close(); } });

function rig() {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-pulse-')));
  const clock = { ms: Date.parse('2026-12-02T09:00:00+08:00') };
  let reply = '';
  let n = 0;
  const ends: ((e: TurnEnd) => void)[] = [];
  const yuan = {
    onTurnEnd: (cb: (e: TurnEnd) => void) => { ends.push(cb); },
    pulseSoon: (run: PulseRun) => run({ now: new Date(clock.ms), memory: '主人在做外贸', complete: async () => reply }),
  };
  const pulse = startPulse({
    ledger, dataDir: mkdtempSync(join(tmpdir(), 'yuan-prop-pulse-data-')), timezone: 'Asia/Shanghai', yuan, now: () => new Date(clock.ms), tickMs: 2_000_000_000, hub: { publish() {} },
    search: async () => { throw new NoSearchKey('没配搜索 key'); },
    accept: () => ({ event_id: `in-pulse-${++n}` }),
  });
  opened.push({ stop: pulse.stop, ledger });
  ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('said','chat','周报还没写，还想看行业消息',1,?)").run(new Date(clock.ms - 60_000).toISOString());
  const beat = async (kind: 'do' | 'watch') => {
    clock.ms += 3_600_001;
    reply = kind === 'do' ? JSON.stringify({ do: { title: `周报 ${n}`, from: 'said', todo: '起草' }, watch: [] }) : JSON.stringify({ do: null, watch: ['行业消息'] });
    await pulse.tick();
    return `in-pulse-${n}`;
  };
  const say = (inboundId: string) => { for (const cb of ends) cb({ turnId: `turn-${inboundId}`, source: 'schedule', via: 'web', outcome: 'replied', scheduleName: null, inboundIds: [inboundId], text: '好' }); };
  // 神谕自己数：先做的每条算一次，看到的只有说出口才算。
  const counted = () => (ledger.db.prepare("SELECT COUNT(*) AS n FROM pulse_runs WHERE kind='do' OR (kind='watch' AND outcome='sent')").get() as { n: number }).n;
  return { beat, say, counted, accepted: () => n };
}

test('每一件当场收尾时，一天的主动行为不超过上限', async () => {
  const f = rig();
  for (const kind of ['do', 'watch', 'do', 'watch', 'do', 'watch'] as const) {
    const before = f.accepted();
    const id = await f.beat(kind);
    if (f.accepted() > before) f.say(id);
  }
  expect(f.accepted()).toBe(DAY_MAX);
  expect(f.counted()).toBe(DAY_MAX);
});

test.fails('看到的那一轮迟迟没收尾时，一天的主动行为也不超过上限', async () => {
  const f = rig();
  await f.beat('do');
  await f.beat('do');
  const watch = await f.beat('watch');
  await f.beat('do');
  f.say(watch);
  expect(f.accepted()).toBeGreaterThanOrEqual(3);
  expect(f.counted()).toBeLessThanOrEqual(DAY_MAX);
});
