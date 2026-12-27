import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { judge } from '../src/pulse/judge.ts';
import { doText } from '../src/pulse/pulse.ts';
import { doneNote, doneSince, insertPulse, pulseDoOf, pulseSources, pulseView, setPulseInbound, ticketOf } from '../src/pulse/store.ts';
import { present, testConfig, testWorkers } from './helpers.ts';

// 「先做」派出去的任务和那一拍之间的线：票的来历里有那条来话和他的原话，之后看板、判一拍、汇报那一轮都顺着它找回去。
const TZ = 'Asia/Shanghai';
const NOW = new Date('2026-12-05T04:00:00Z');
const SAID = '周报草稿你先弄一下';
let dir: string; let ledger: Ledger; let writer: MemoryWriter;
let calls = 0;
const quiet = { kick() {} } as unknown as YuanApi;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-pulse-link-')));
  ledger = new Ledger(dir);
  writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: TZ });
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

/** 他说一句要做的，一拍判出来「先做」，起了一轮；返回那一轮来话的号和他原话的号。 */
function pulseDo(title = '起草周报') {
  const said = acceptInput({ writer, ledger, yuan: quiet }, { source: 'chat', via: 'web', text: SAID });
  const turn = acceptInput({ writer, ledger, yuan: quiet }, { source: 'schedule', scheduleName: '先做', text: doText({ title, from: said.event_id, todo: '汇总数据', said: SAID, saidAt: said.recorded_at }, TZ) });
  setPulseInbound(ledger, insertPulse(ledger, { at: NOW, kind: 'do', title, srcEventId: said.event_id }), turn.event_id);
  return { said: said.event_id, turn: turn.event_id };
}

/** 和 yuan.ts 里一样：这一轮的来话 + pulseSources。 */
async function dispatch(turnInbound: string, args: object = {}) {
  const config = testConfig(dir, 'http://fake.invalid');
  const tool = present(taskTools({
    status: { env: {}, apiModels: () => [] }, ledger, writer, workers: testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } }), dataDir: dir, deviceId: 'mac', turnId: `turn-${++calls}`, threadId: 'main',
    srcEventIds: pulseSources(ledger, [turnInbound]), wake: () => {}, updated: () => {}, timezone: config.timezone,
  })[0]);
  return (await tool.execute('call', { title: '起草周报', goal: '汇总本周数据写成草稿', ...args })).details as { ok: boolean; ticket_id: string };
}
const ticket = (id: string) => present(new Tickets(ledger).get(id));

describe('先做派出去的任务', () => {
  it('票的来历记着那一轮的来话和他的原话；交给工人的说明里有他的原话，没有「先做」的模板', async () => {
    const p = pulseDo();
    const r = await dispatch(p.turn);
    expect(r.ok).toBe(true);
    expect((JSON.parse(ticket(r.ticket_id).mandate) as { src_event_ids: string[] }).src_event_ids).toEqual([p.turn, p.said]);
    const brief = (ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(r.ticket_id) as { brief: string }).brief;
    expect(brief).toContain(SAID);
    expect(brief).not.toContain('先做。下面这件事是他说了要做');
  });

  it('不是「先做」那一轮派的：来历里只有他自己的话，pulseSources 不添东西', () => {
    const said = acceptInput({ writer, ledger, yuan: quiet }, { source: 'chat', via: 'web', text: SAID });
    expect(pulseSources(ledger, [said.event_id])).toEqual([]);
  });

  it('顺着来话找回票：多张取最早一张，不是派出去的就是 null', async () => {
    const p = pulseDo();
    const first = await dispatch(p.turn);
    await dispatch(p.turn, { title: '再弄一份', goal: '另一份的目标' });
    expect(ticketOf(ledger, p.turn)).toBe(first.ticket_id);
    expect(ticketOf(ledger, 'in-none')).toBeNull();
  });

  it('看板那一行带上票号', async () => {
    const p = pulseDo();
    expect(pulseView(ledger, TZ, NOW).runs[0]?.ticket_id).toBeNull();
    const r = await dispatch(p.turn);
    expect(pulseView(ledger, TZ, NOW).runs[0]?.ticket_id).toBe(r.ticket_id);
  });
});

describe('汇报那一轮的附加说明', () => {
  it('先做的票：标题、他说那句话的时刻和原话；别的票没有', async () => {
    const p = pulseDo();
    const r = await dispatch(p.turn);
    const other = await dispatch('in-else', { title: '别的事', goal: '整理上月发票' });
    expect(pulseDoOf(ledger, [r.ticket_id])).toEqual([{ title: '起草周报', said: SAID, saidAt: expect.any(String) }]);
    expect(pulseDoOf(ledger, [other.ticket_id])).toEqual([]);
    const note = doneNote(ledger, [r.ticket_id], TZ) ?? '';
    expect(note).toMatch(/^「起草周报」是你没等他点、自己先做的：他 \d\d-\d\d \d\d:\d\d 说过「周报草稿你先弄一下」。头一句说清这是你先做的/);
    expect(doneNote(ledger, [other.ticket_id], TZ)).toBeNull();
  });

  it('同一件事的几张票只说一次', async () => {
    const p = pulseDo();
    const a = await dispatch(p.turn);
    const b = await dispatch(p.turn, { title: '续做', goal: '补完图表' });
    expect(pulseDoOf(ledger, [a.ticket_id, b.ticket_id])).toHaveLength(1);
  });
});

describe('判一拍看到的「先做过的」', () => {
  const material = async (now: Date) => {
    let prompt = '';
    await judge({ ledger, timezone: TZ, now, memory: '', complete: async (_s, p) => { prompt = p; return '{"do":null,"watch":[]}'; } });
    return /<yuan_data kind="pulse_done">\n([\s\S]*?)\n<\/yuan_data>/.exec(prompt)?.[1];
  };

  it('派了票的带着票现在的状态，没派票的只有标题；状态跟着票走', async () => {
    const p = pulseDo('起草周报');
    insertPulse(ledger, { at: NOW, kind: 'do', title: '没派出去的事' });
    const r = await dispatch(p.turn);
    const day = new Date('2026-12-05T06:00:00Z');
    expect(doneSince(ledger, new Date(NOW.getTime() - 1000)).map((x) => [x.title, x.state])).toEqual([['起草周报', '待开工'], ['没派出去的事', null]]);
    expect(await material(day)).toBe('12-05 起草周报（任务待开工）\n12-05 没派出去的事');
    new Tickets(ledger).setState(r.ticket_id, 'ended', 'done');
    expect(await material(day)).toBe('12-05 起草周报（任务已交付，内容没核实）\n12-05 没派出去的事');
  });
});
