import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { recordReport } from '../../src/ledger/reports.ts';
import { judge } from '../../src/pulse/judge.ts';
import { startPulse, type PulseRun } from '../../src/pulse/pulse.ts';
import { heldReport } from '../../src/pulse/store.ts';
import { refreshSuggestions } from '../../src/suggest/generate.ts';
import { forAll, type Draw } from './kit.ts';

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'yuan-prop-offset-')); dirs.push(d); return d; };
const ledger = new Ledger(temp());
afterAll(() => { ledger.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const TZ = 'Asia/Shanghai'; const MIN = 60_000; const DAY = 86_400_000;
/** 同一时刻换一种偏移写法。 */
function written(ms: number, offset: number | null): string {
  if (offset === null) return new Date(ms).toISOString();
  const two = (n: number) => String(n).padStart(2, '0');
  const abs = Math.abs(offset);
  return `${new Date(ms + offset * MIN).toISOString().slice(0, -1)}${offset < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}
const offset = (d: Draw) => d.pick([null, 0, 480, 330, 345, 840, -300, -720, -570]);
/** 离窗口边界不超过一天半，偏移写法错位正好翻得过去。 */
const ago = (d: Draw, window: number) => Math.max(1, window + d.int(-2160, 2160));
const say = (at: string, body: string) => {
  ledger.db.prepare('DELETE FROM inbound').run();
  ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-said','chat',?,1,?)").run(body, at);
};
/** 两边都要出现过，且有按字面比会比错的例子。 */
const tally = () => { const t = { inside: 0, outside: 0, tricky: 0 }; return { t, note(inside: boolean, at: string, edge: number) { if (inside) t.inside++; else t.outside++; if ((at >= new Date(edge).toISOString()) !== inside) t.tricky++; } }; };
const enough = (t: { inside: number; outside: number; tricky: number }) => expect(Math.min(t.inside, t.outside, t.tricky), JSON.stringify(t)).toBeGreaterThan(3);

it('夜里压不压汇报，按主人最后说话的时刻算，和时间戳怎么写偏移无关', async () => {
  ledger.db.prepare("INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES ('2026-12-02T01:00:00Z','do','周报','in-said','in-turn')").run();
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tk','票','g','ended',?,'x','x')").run(JSON.stringify({ src_event_ids: ['in-turn'] }));
  recordReport(ledger, 'op', 'tk', 'done');
  const fact = (ledger.db.prepare('SELECT id FROM report_facts').get() as { id: number }).id;
  ledger.db.prepare("INSERT INTO report_batches (op_id,inbound_id,thread_id,fact_ids,text) VALUES ('b','in-report','thr-main',?,'x')").run(JSON.stringify([fact]));
  const { t, note } = tally();
  // 当地 23:00 到次日 08:00 之间。
  await forAll((d) => ({ now: Date.parse('2026-12-02T15:00:00Z') + d.int(0, 539) * MIN, age: ago(d, 30), offset: offset(d) }), ({ now, age, offset: o }) => {
    const at = written(now - age * MIN, o);
    say(at, '在吗');
    expect(heldReport(ledger, 'in-report', new Date(now), TZ), at).toBe(age > 30);
    note(age <= 30, at, now - 30 * MIN);
  }, { runs: 200 });
  enough(t);
});

it('先做和推荐看的近七天原话，按时刻截，和偏移写法无关', async () => {
  const { t, note } = tally();
  const now = Date.parse('2026-12-10T04:00:00Z');
  await forAll((d) => ({ age: ago(d, 7 * 1440), offset: offset(d) }), async ({ age, offset: o }) => {
    const at = written(now - age * MIN, o);
    say(at, '记号甲');
    const prompts: string[] = [];
    const complete = async (_s: string, p: string) => { prompts.push(p); return '{"do":null,"watch":[],"items":[]}'; };
    await judge({ ledger, timezone: TZ, now: new Date(now), memory: '', complete });
    await refreshSuggestions({ ledger, timezone: TZ, now: new Date(now), memory: '', complete });
    expect(prompts.map((p) => p.includes('记号甲')), at).toEqual([age <= 7 * 1440, age <= 7 * 1440]);
    note(age <= 7 * 1440, at, now - 7 * DAY);
  }, { runs: 80 });
  enough(t);
});

it('主人一天内说过话才起一拍，按时刻算', async () => {
  const { t, note } = tally();
  await forAll((d) => ({ age: ago(d, 1440), offset: offset(d) }), async ({ age, offset: o }) => {
    const now = Date.parse('2026-12-10T02:00:00Z');
    const at = written(now - age * MIN, o);
    say(at, '在吗');
    ledger.db.prepare('DELETE FROM pulse_runs').run();
    let prompts = 0;
    const pulse = startPulse({ ledger, dataDir: temp(), timezone: TZ, now: () => new Date(now), tickMs: 2_000_000_000, hub: { publish() {} },
      yuan: { onTurnEnd() {}, pulseSoon: (run: PulseRun) => run({ now: new Date(now), memory: '', complete: async () => { prompts++; return '{"do":null,"watch":[]}'; } }) },
      search: async () => [], accept: () => ({ event_id: 'x' }) });
    await pulse.tick();
    pulse.stop();
    expect(prompts, at).toBe(age <= 1440 ? 1 : 0);
    note(age <= 1440, at, now - DAY);
  }, { runs: 60 });
  enough(t);
});
