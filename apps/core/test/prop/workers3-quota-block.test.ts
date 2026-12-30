import { expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { quotaSample } from '../../src/metrics/calls.ts';
import { blockedWorkers } from '../../src/workers/status.ts';
import { testWorkers } from '../helpers.ts';
import { forAll } from './kit.ts';
import { scratch } from './workers3-shim-rig.ts';

const FAMILY = { claude: 'claude', codex: 'codex', agy: 'antigravity', sub: undefined } as const;
type Name = keyof typeof FAMILY;
const NAMES = Object.keys(FAMILY) as Name[];
// 原话点名的窗口；null 是没说哪个。
const HITS = [{ raw: "You've hit your 5-hour limit", window: 300 }, { raw: "You've hit your weekly limit", window: 10080 }, { raw: "You've hit your usage limit.", window: null }];
const WINDOWS = [{ name: 'short', mins: 300 }, { name: 'week', mins: 10080 }, { name: 'week-b', mins: 10080 }];
const T0 = Date.UTC(2026, 11, 26, 0); const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();

type Op =
  | { op: 'hit'; step: number; worker: Name; hit: number }
  | { op: 'read'; step: number; family: string; window: number; pct: number; reset: 'future' | 'past' | 'none'; direct: boolean }
  | { op: 'round'; step: number; worker: Name; status: 'completed' | 'failed'; cancel: string | null };

it('工人被挡当且仅当最近一次撞限还没到点、之后没做成过一轮、相关窗口也没有全部读到有余量', async () => {
  const d = scratch(); const ledger = new Ledger(d);
  const { workers } = testWorkers({ claude: { adapter: 'claude-agent-acp', executable: 'x' }, codex: { adapter: 'codex-acp', executable: 'bundled' },
    agy: { adapter: 'acp', agent: 'antigravity', executable: 'x' }, sub: { adapter: 'yuan-agent', executable: 'bundled', model: 'm' } });
  ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES('t','t','g','ended','{}','x','x')").run();
  const seen = { blocked: 0, byRound: 0, byReading: 0, byTime: 0, held: 0 };
  await forAll((g) => ({
    ops: g.list((): Op => {
      const step = g.pick([0, 1, 20, 90]); const kind = g.pick(['hit', 'hit', 'read', 'read', 'read', 'round'] as const);
      if (kind === 'hit') return { op: 'hit', step, worker: g.pick(NAMES), hit: g.int(0, 2) };
      if (kind === 'round') return { op: 'round', step, worker: g.pick(NAMES), status: g.pick(['completed', 'completed', 'failed']), cancel: g.pick([null, null, 'steer']) };
      return { op: 'read', step, family: g.pick(['claude', 'codex', 'antigravity']), window: g.int(0, 2), pct: g.pick([0, 40, 99, 100]), reset: g.pick(['future', 'future', 'past', 'none']), direct: g.bool() };
    }, 1, 12),
    later: g.pick([0, 30, 200, 299, 300, 301, 600]),
  }), ({ ops, later }) => {
    ledger.db.exec('SAVEPOINT q');
    try {
      let t = 0; let n = 0;
      const played = ops.map((o) => ({ ...o, at: (t += o.step) }));
      const now = t + later;
      for (const o of played) {
        if (o.op === 'read') {
          const w = WINDOWS[o.window] as (typeof WINDOWS)[number];
          const who = o.direct && o.family !== 'antigravity' ? o.family : `brain:${o.family}`;
          quotaSample(ledger, { who, window: w.name, windowMins: w.mins, usedPct: o.pct, at: iso(o.at), resetsAt: o.reset === 'none' ? null : iso(o.reset === 'future' ? now + 60 : now - 1) });
          continue;
        }
        const id = `a${n++}`;
        ledger.db.prepare("INSERT INTO assignments(id,ticket_id,worker,node_id,status,started_at,cancel_kind) VALUES(?,'t',?,'mac',?,?,?)")
          .run(id, o.worker, o.op === 'round' ? o.status : 'completed', iso(o.at), o.op === 'round' ? o.cancel : null);
        if (o.op === 'hit') ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'worker_quota',?,?)").run(id, JSON.stringify({ raw: HITS[o.hit]?.raw, reset_text: null, message: 'm' }), iso(o.at));
      }
      const got = blockedWorkers(ledger, workers, new Date(iso(now)));
      for (const name of NAMES) {
        const last = played.findLastIndex((o) => o.op === 'hit' && o.worker === name);
        const hit = played[last] as (Extract<Op, { op: 'hit' }> & { at: number }) | undefined;
        let blocked = false;
        if (hit) {
          // 原话没给时间：记下后 5 小时。
          const due = now >= hit.at + 300;
          const worked = played.some((o) => o.op === 'round' && o.worker === name && o.status === 'completed' && o.cancel === null && o.at > hit.at);
          // 每个来源每个窗口只认最新的一条；它的周期过了（没报重置时间的按窗口长度算）就整条不算。
          const newest = new Map<string, { at: number; pct: number; name: string; mins: number; over: boolean }>();
          for (const o of played) {
            if (o.op !== 'read' || o.family !== FAMILY[name]) continue;
            const w = WINDOWS[o.window] as (typeof WINDOWS)[number];
            const key = `${o.direct && o.family !== 'antigravity'} ${w.name}`;
            if (o.at >= (newest.get(key)?.at ?? -1)) newest.set(key, { at: o.at, pct: o.pct, name: w.name, mins: w.mins, over: o.reset === 'past' || (o.reset === 'none' && o.at + w.mins <= now) });
          }
          const latest = new Map<string, { at: number; pct: number; mins: number }>();
          for (const r of newest.values()) if (!r.over && r.at > (latest.get(r.name)?.at ?? -1)) latest.set(r.name, r);
          // 同一刻的两条读数分不出先后，这种不判。
          const tied = played.some((a, i) => a.op === 'read' && played.some((b, j) => j > i && b.op === 'read' && a.at === b.at && a.family === b.family && a.window === b.window));
          if (tied) continue;
          const readings = [...latest.values()]; const want = HITS[hit.hit]?.window ?? null;
          const relevant = readings.filter((r) => want === null || r.mins === want);
          const back = !readings.some((r) => r.pct >= 100) && relevant.length > 0 && relevant.every((r) => r.at > hit.at);
          blocked = !due && !worked && !back;
          if (due) seen.byTime++; else if (worked) seen.byRound++; else if (back) seen.byReading++; else if (readings.length) seen.held++;
        }
        expect(got.has(name), `${name} @${now}`).toBe(blocked);
        if (blocked) seen.blocked++;
      }
    } finally { ledger.db.exec('ROLLBACK TO q'); ledger.db.exec('RELEASE q'); }
  }, { runs: 1500, seed: 8 });
  ledger.close();
  for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(30);
});
