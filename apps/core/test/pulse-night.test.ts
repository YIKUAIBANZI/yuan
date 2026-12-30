import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Yuan } from '../src/agent/yuan.ts';
import { originTools } from '../src/agent/tools/origins.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { judge } from '../src/pulse/judge.ts';
import { acceptInput } from '../src/agent/input.ts';
import { insertProposal, settleProposal } from '../src/bots/store.ts';
import { doText, startPulse, type PulseRun } from '../src/pulse/pulse.ts';
import { doneNote, doneSince, heldReport } from '../src/pulse/store.ts';
import { createGate, type FakeStep } from './fakes/fake-llm.ts';
import { present, testConfig, waitFor } from './helpers.ts';
import { fixture } from './m3-fixture.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(`${s}+08:00`);
const MIN = 60_000;
const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });

// ---- 判一拍的材料：元在主线说的话 ----

function judgeRig(nowAt = '2026-12-02T10:00:00') {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-judge-'));
  const ledger = new Ledger(dataDir);
  opened.push(ledger);
  const now = at(nowAt);
  // 流水里的时刻跟着写入时的钟走，所以每条话先拨钟再写。
  let clock = now;
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: TZ, now: () => clock });
  const owner = (id: string, body: string, when: string) =>
    ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,'chat',?,1,?)").run(id, body, at(when).toISOString());
  const yuan = (text: string, when: string, extra: Parameters<MemoryWriter['assistant']>[8] = {}, reactionTo?: string) => {
    clock = at(when);
    writer.assistant(text, `t-${Math.random()}`, ['in-x'], 'thr-main', undefined, undefined, undefined, reactionTo, extra);
  };
  const owned = async () => {
    let prompt = '';
    await judge({ ledger, timezone: TZ, now, memory: '', complete: async (_s, p) => { prompt = p; return '{"do":null,"watch":[]}'; } });
    return (/<yuan_data kind="owner_said">\n([\s\S]*?)\n<\/yuan_data>/.exec(prompt)?.[1] ?? '').split('\n');
  };
  return { ledger, owner, yuan, owned };
}

describe('判一拍：元在主线说的话', () => {
  it('夹在主人带编号的话之间按时间摆，元的话不带编号、以「元」开头', async () => {
    const r = judgeRig();
    r.owner('in-a', '我想去京都', '2026-12-01T15:00:00');
    r.yuan('京都我可以替你查机票', '2026-12-01T15:01:00');
    r.owner('in-b', '先放着吧', '2026-12-01T16:00:00');
    expect(await r.owned()).toEqual([
      '[in-a] 12-01 15:00 我想去京都',
      '元 12-01 15:01 京都我可以替你查机票',
      '[in-b] 12-01 16:00 先放着吧',
    ]);
  });

  it('只收主线：旁聊、表情回应、昨天零点之前的都不进；超过 200 字截断', async () => {
    const r = judgeRig();
    r.yuan('旁聊里的话', '2026-12-01T15:00:00', { conv: 'conv-1' });
    r.yuan('👍', '2026-12-01T15:01:00', {}, 'in-a');
    r.yuan('前天夜里说的', '2026-11-30T23:59:00');
    r.yuan('长'.repeat(300), '2026-12-01T00:00:00');
    const lines = await r.owned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(`元 12-01 00:00 ${'长'.repeat(200)}`);
  });

  it('超出 1500 token 的预算：元最老的话先丢，主人更早的话（不带编号）还在', async () => {
    const r = judgeRig();
    r.owner('in-old', '前天的一句话', '2026-11-30T09:00:00');
    r.owner('in-new', '昨天的一句话', '2026-12-01T09:00:00');
    // 每条约 200 字，30 条远超预算；时间递增，最早的一条应该被挤掉。
    for (let i = 0; i < 30; i++) r.yuan(`第${String(i).padStart(2, '0')}条${'说'.repeat(197)}`, `2026-12-01T${String(10 + Math.floor(i / 6)).padStart(2, '0')}:${String((i % 6) * 10).padStart(2, '0')}:00`);
    const lines = await r.owned();
    const yuanLines = lines.filter((l) => l.startsWith('元 '));
    expect(yuanLines.length).toBeGreaterThan(0);
    expect(yuanLines.length).toBeLessThan(30);
    expect(yuanLines.at(-1)).toContain('第29条');
    expect(yuanLines.some((l) => l.includes('第00条'))).toBe(false);
    expect(lines).toContain('11-30 前天的一句话');
    expect(lines).toContain('[in-new] 12-01 09:00 昨天的一句话');
  });

  it('from 不是主人带编号的那几句（比如指向元的话）：不给先做', async () => {
    const r = judgeRig();
    r.owner('in-a', '我想去京都', '2026-12-01T15:00:00');
    r.yuan('京都我可以替你查机票', '2026-12-01T15:01:00');
    const out = await judge({ ledger: r.ledger, timezone: TZ, now: at('2026-12-02T10:00:00'), memory: '',
      complete: async () => JSON.stringify({ do: { title: '查京都机票', from: 'evt-mac-000001', todo: '查票价' }, watch: [] }) });
    expect(out.do).toBeNull();
  });
});

// ---- 夜里那一拍的文字 ----

describe('先做的文字：白天和夜里', () => {
  const d = { title: '写周报草稿', from: 'in-1', todo: '汇总数据', said: '周报弄一下', saidAt: '2026-12-02T01:00:00.000Z' };

  it('白天夜里都先看专岗、没对口的派工人；夜里的结果明早再说', () => {
    const day = doText(d, TZ);
    const night = doText(d, TZ, true);
    for (const text of [day, night]) {
      expect(text).toContain('assign_bot');
      expect(text).toContain('没有对口的再派给工人');
    }
    expect(day).not.toContain('他这会儿多半要睡了');
    expect(night).toContain('他这会儿多半要睡了');
    expect(night).toContain('结果明早再说');
  });

  it('做完那一轮的附加说明教元把几个答案写成「[[…]] [[…]]」一行', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-note-'));
    const ledger = new Ledger(dataDir);
    opened.push(ledger);
    ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-said','chat','周报弄一下',1,?)").run('2026-12-02T01:00:00.000Z');
    ledger.db.prepare('INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES (?,?,?,?,?)').run('2026-12-02T02:00:00.000Z', 'do', '写周报草稿', 'in-said', 'in-turn');
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tk-1','t','g','ended',?,'x','x')").run(JSON.stringify({ src_event_ids: ['in-turn', 'in-said'] }));
    expect(doneNote(ledger, ['tk-1'], TZ)).toContain('[[查机票和签证]] [[先放着]]');
  });
});

describe('list_origins：每小时一拍那句', () => {
  it('说 8 点到零点，夜里做的结果第二天早上说', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-origins-'));
    const config = testConfig(dataDir, 'http://127.0.0.1:9');
    config.timezone = TZ;
    const ledger = new Ledger(dataDir);
    opened.push(ledger);
    const env = { dataDir, config } as unknown as ToolEnv;
    const tool = present(originTools({ ledger, watchdog: watchdogSchema.parse({}) })(env)[0]);
    const { builtin } = (await tool.execute('x', {})).details as { builtin: string[] };
    const line = present(builtin.find((s) => s.startsWith('每小时一拍')));
    expect(line).toContain('8 点到零点');
    expect(line).toContain('23 点以后做的结果第二天早上说');
  });
});

// ---- 压着不说：heldReport ----

type Spec = { pulse: boolean; category?: string };

function heldRig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-held-'));
  const ledger = new Ledger(dataDir);
  opened.push(ledger);
  const { db } = ledger;
  let n = 0;
  db.prepare("INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES ('2026-12-02T01:00:00Z','do','写周报','in-said','in-pulse-turn')").run();
  /** 一条汇报：每张票一条事实；pulse=true 的票是「先做」那一轮派出去的。 */
  const report = (specs: Spec[]) => {
    const id = `in-report-${++n}`;
    const facts: number[] = [];
    specs.forEach((s, i) => {
      const t = `tk-${n}-${i}`;
      const src = s.pulse ? ['in-pulse-turn', 'in-said'] : ['in-chat-1'];
      db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,?,'ended',?,'x','x')").run(t, `票${i}`, 'g', JSON.stringify({ src_event_ids: src }));
      recordReport(ledger, `op-${t}`, t, (s.category ?? 'done') as 'done');
      facts.push((db.prepare('SELECT id FROM report_facts WHERE op_id=?').get(`op-${t}`) as { id: number }).id);
    });
    db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,'report','汇报',0,?)").run(id, new Date().toISOString());
    db.prepare('INSERT INTO report_batches (op_id,inbound_id,thread_id,fact_ids,text) VALUES (?,?,?,?,?)').run(`batch-${id}`, id, 'thr-main', JSON.stringify(facts), '汇报');
    return id;
  };
  const chat = (when: string) => db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,'chat','在吗',1,?)").run(`in-chat-${++n}`, at(when).toISOString());
  const schedule = (o: { next?: string; conv?: string | null; enabled?: number } = {}) =>
    db.prepare("INSERT INTO schedules (id,name,kind,cron,prompt,enabled,next_at,created_at,updated_at,conv) VALUES (?,?,'cron','0 8 * * *','晨报',?,?,'x','x',?)")
      .run(`sch-${++n}`, '晨报', o.enabled ?? 1, o.next ? at(o.next).toISOString() : null, o.conv ?? null);
  const queued = (turnStatus: string | null, conv: string | null = null) => {
    const id = `in-sched-${++n}`;
    if (turnStatus) db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES (?,'web','schedule',?,'x')").run(`turn-${id}`, turnStatus);
    db.prepare("INSERT INTO inbound (id,source,body,processed,created_at,turn_id,conv) VALUES (?,'schedule','晨报',0,'x',?,?)").run(id, turnStatus ? `turn-${id}` : null, conv);
  };
  const held = (id: string, when: string) => heldReport(ledger, id, at(when), TZ);
  return { report, chat, schedule, queued, held };
}

describe('先做的汇报：夜里压到早上说', () => {
  it('夜里 02:00、主人没说话：压着；到 08:00 放出来', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    expect(r.held(id, '2026-12-03T02:00:00')).toBe(true);
    expect(r.held(id, '2026-12-03T07:59:00')).toBe(true);
    expect(r.held(id, '2026-12-03T08:00:00')).toBe(false);
  });

  it('23:00 以后也算夜里', () => {
    const r = heldRig();
    expect(r.held(r.report([{ pulse: true }]), '2026-12-02T23:30:00')).toBe(true);
  });

  it('夜里但主人 30 分钟内说过话：马上说；过了 30 分钟又压着', () => {
    const r = heldRig();
    r.chat('2026-12-03T01:45:00');
    const id = r.report([{ pulse: true }]);
    expect(r.held(id, '2026-12-03T02:00:00')).toBe(false);
    expect(r.held(id, '2026-12-03T02:30:00')).toBe(true);
  });

  it('一张先做、一张普通的混在一起，或只有普通票：夜里也马上说', () => {
    const r = heldRig();
    expect(r.held(r.report([{ pulse: true }, { pulse: false }]), '2026-12-03T02:00:00')).toBe(false);
    expect(r.held(r.report([{ pulse: false }]), '2026-12-03T02:00:00')).toBe(false);
  });

  it.each(['milestone', 'progress', 'blocked', 'needs_approval', 'failed'])('先做那张票的 %s 事实夜里也压着', (category) => {
    const r = heldRig();
    expect(r.held(r.report([{ pulse: true, category }]), '2026-12-03T02:00:00')).toBe(true);
  });
});

describe('先做的汇报：白天等主线定时先说', () => {
  it('主线有定时来话排着（晨报）：压着；那一轮跑完（回话了）放出来', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.queued(null);
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(true);
  });

  it('定时那一轮正在跑也压着', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.queued('running');
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(true);
  });

  it('定时那一轮失败了：不压', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.queued('failed');
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(false);
  });

  it('旁聊里的定时来话不算主线', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.queued(null, 'conv-1');
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(false);
  });

  it('主线定时 15 分钟内要到：压着；20 分钟后才到：不压；到点之后：不压', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.schedule({ next: '2026-12-03T10:15:00' });
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(true);
    expect(r.held(id, '2026-12-03T10:14:00')).toBe(true);
    expect(r.held(id, '2026-12-03T09:55:00')).toBe(false);
    expect(r.held(id, '2026-12-03T10:15:01')).toBe(false);
  });

  it('关掉的、旁聊的定时不算；普通票的汇报不被定时压着', () => {
    const r = heldRig();
    const id = r.report([{ pulse: true }]);
    r.schedule({ next: '2026-12-03T10:05:00', enabled: 0 });
    r.schedule({ next: '2026-12-03T10:05:00', conv: 'conv-1' });
    expect(r.held(id, '2026-12-03T10:00:00')).toBe(false);
    r.schedule({ next: '2026-12-03T10:05:00' });
    expect(r.held(r.report([{ pulse: false }]), '2026-12-03T10:00:00')).toBe(false);
  });
});

// ---- 整条路径：压着时元不开口，放出来后说一次 ----

describe('先做的汇报：从压着到说出口', () => {
  async function rig(start: string) {
    const f = fixture();
    const fake = startInProcessFakeLLM();
    const clock = { ms: at(start).getTime() };
    const router = new Yuan({ dataDir: f.d, ledger: f.ledger, writer: f.writer, config: testConfig(f.d, fake.baseUrl), env: { YUAN_TEST_KEY: 'fake' }, emit: (e) => f.hub.publish(e), now: () => new Date(clock.ms) });
    const { db } = f.ledger;
    db.prepare("INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES (?,'do','写周报','in-said','in-pulse-turn')").run(new Date(clock.ms).toISOString());
    db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.src_event_ids',json('[\"in-pulse-turn\",\"in-said\"]')) WHERE id=?").run(f.ticket.id);
    db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
    recordReport(f.ledger, `ticket:${f.ticket.id}:asg-1:ended:done`, f.ticket.id, 'done');
    const said = () => readArchive(f.d, 'mac').filter((e) => e.type === 'assistant_message').map((e) => e.text);
    const sent = () => (db.prepare("SELECT COUNT(*) AS n FROM effects WHERE kind='channel_send'").get() as { n: number }).n;
    return { f, fake, clock, router, said, sent, close: async () => { await router.close(); await fake.close(); } };
  }

  it('02:00 主人没说话：不叫醒大脑、不发渠道，08:00 说一次', async () => {
    const r = await rig('2026-12-03T02:00:00');
    r.fake.plan.push({ text: '周报草稿弄好了。' });
    try {
      r.router.report(r.clock.ms); await r.router.settled();
      expect(r.said()).toEqual([]);
      expect(r.fake.requests).toHaveLength(0);
      expect(r.sent()).toBe(0);
      // 压着时每一拍都不起轮。
      r.clock.ms += 60 * MIN; r.router.report(r.clock.ms); await r.router.settled();
      expect(r.fake.requests).toHaveLength(0);
      r.clock.ms = at('2026-12-03T08:00:00').getTime();
      r.router.report(r.clock.ms); await r.router.settled();
      expect(r.said()).toEqual(['周报草稿弄好了。']);
      r.router.report(r.clock.ms + MIN); await r.router.settled();
      expect(r.said()).toHaveLength(1);
    } finally { await r.close(); }
  }, 30_000);

  it('02:00 但主人刚说过话：马上说', async () => {
    const r = await rig('2026-12-03T02:00:00');
    r.fake.plan.push({ text: '周报草稿弄好了。' });
    try {
      r.f.ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-awake','chat','还没睡',1,?)").run(new Date(r.clock.ms - 10 * MIN).toISOString());
      r.router.report(r.clock.ms); await r.router.settled();
      expect(r.said()).toEqual(['周报草稿弄好了。']);
    } finally { await r.close(); }
  }, 30_000);

  it('白天主线有晨报排着：晨报那一轮先跑完，汇报再说', async () => {
    const r = await rig('2026-12-03T08:01:00');
    r.fake.plan.push({ text: '早，今天没有安排。' }, { text: '周报草稿弄好了。' });
    try {
      r.f.ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at,schedule_name) VALUES ('in-brief','schedule','晨报',0,?,'晨报')").run(new Date(r.clock.ms).toISOString());
      // 先落汇报（压着），再由定时来话起轮；晨报那一轮结束后汇报才放出来。
      r.router.report(r.clock.ms); r.router.kick(); await r.router.settled();
      expect(r.said()).toEqual(['早，今天没有安排。', '周报草稿弄好了。']);
    } finally { await r.close(); }
  }, 30_000);
});

// ---- 夜里那一拍：判先做、不去看 ----

describe('每小时一拍：夜里', () => {
  function beat(start: string) {
    const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-night-beat-')));
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-beat-data-'));
    const clock = { ms: at(start).getTime() };
    let reply = '{"do":null,"watch":["AI coding agent release"]}';
    let searches = 0;
    const accepted: { scheduleName: string; text: string }[] = [];
    const pulse = startPulse({
      ledger, dataDir, timezone: TZ, now: () => new Date(clock.ms), tickMs: 2_000_000_000, hub: { publish() {} },
      yuan: { onTurnEnd() {}, pulseSoon: (run: PulseRun) => run({ now: new Date(clock.ms), memory: '', complete: async () => reply }) },
      search: async () => { searches++; return []; },
      accept: (input) => { accepted.push({ scheduleName: input.scheduleName, text: input.text }); return { event_id: `in-pulse-${accepted.length}` }; },
    });
    opened.push(ledger);
    const said = ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-weekly','chat','周报弄一下',1,?)");
    said.run(new Date(clock.ms - 30 * MIN).toISOString());
    return { ledger, pulse, accepted, searches: () => searches, setReply: (r: string) => { reply = r; }, kinds: () => (ledger.db.prepare('SELECT kind FROM pulse_runs ORDER BY id').all() as { kind: string }[]).map((r) => r.kind) };
  }
  const DO = JSON.stringify({ do: { title: '写周报草稿', from: 'in-weekly', todo: '汇总数据' }, watch: [] });

  it('23:xx 判出要看的但没有先做：不看、不搜索，落一行 idle', async () => {
    const b = beat('2026-12-02T23:30:00');
    await b.pulse.tick();
    expect(b.searches()).toBe(0);
    expect(b.accepted).toEqual([]);
    expect(b.kinds()).toEqual(['idle']);
  });

  it('白天同样的判法：会去看', async () => {
    const b = beat('2026-12-02T14:00:00');
    await b.pulse.tick();
    expect(b.kinds()).toEqual(['watch']);
  });

  it('23:xx 判出先做：起的那一轮用夜里的文字', async () => {
    const b = beat('2026-12-02T23:30:00');
    b.setReply(DO);
    await b.pulse.tick();
    expect(b.accepted).toHaveLength(1);
    expect(present(b.accepted[0]).text).toContain('他这会儿多半要睡了');
    expect(present(b.accepted[0]).text).toContain('他这会儿多半要睡了');
  });

  it('白天判出先做：用白天的文字', async () => {
    const b = beat('2026-12-02T14:00:00');
    b.setReply(DO);
    await b.pulse.tick();
    expect(present(b.accepted[0]).text).not.toContain('他这会儿多半要睡了');
    expect(present(b.accepted[0]).text).not.toContain('他这会儿多半要睡了');
  });

  it('02:00 他点「现在看一眼」：照样能看，先做用白天的文字', async () => {
    const b = beat('2026-12-03T02:00:00');
    await b.pulse.runNow();
    expect(b.kinds()).toEqual(['watch']);
    const c = beat('2026-12-03T02:00:00');
    c.setReply(DO);
    await c.pulse.runNow();
    expect(present(c.accepted[0]).text).not.toContain('他这会儿多半要睡了');
  });
});

// ---- 「先做」交给专岗 ----

describe('先做交给专岗', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

  // 主人一小时前说过「周报弄一下」；那一拍判出先做，元整件交给专岗「运营」。
  async function rig(start: string) {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-night-bot-'));
    const fake = startInProcessFakeLLM();
    const config = testConfig(dataDir, fake.baseUrl);
    const ledger = new Ledger(dataDir);
    opened.push(ledger);
    const clock = { ms: at(start).getTime() };
    const now = () => new Date(clock.ms);
    const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: TZ, now });
    const yuan = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {}, now, retryDelaysMs: [0, 0, 0], fillModel: async () => '{"ops":[]}', activityModel: async () => '{"title":null,"result":null}', voiceModel: null });
    closers.push(async () => { await yuan.close(); await fake.close(); });
    const { db } = ledger;
    settleProposal(db, insertProposal(db, { name: '运营', role: '写周报。', skills: [], reason: 'r', domain: null, at: now().toISOString() }), now().toISOString());
    const main: FakeStep[] = []; const bot: FakeStep[] = [];
    fake.plan.shift = () => {
      const body = fake.requests.at(-1)?.body ?? '';
      return body.includes('"assign_bot"') ? main.shift() ?? { text: 'NO_REPLY' } : bot.shift() ?? { text: '好' };
    };
    const assign: FakeStep = { text: '', toolCalls: [{ name: 'assign_bot', arguments: { bot: '运营', title: '起草周报', goal: '汇总本周数据成草稿', deliverable: '一份草稿', acceptance: ['有草稿'] }, id: 'c-assign' }] };
    db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-owner','chat','周报弄一下',1,?)").run(new Date(clock.ms - 60 * MIN).toISOString());
    const pulse = startPulse({ ledger, dataDir, timezone: TZ, now, tickMs: 2_000_000_000, hub: { publish() {} }, search: async () => [],
      yuan: { onTurnEnd: (cb) => yuan.onTurnEnd(cb), pulseSoon: (run: PulseRun) => run({ now: now(), memory: '', complete: async () => JSON.stringify({ do: { title: '起草周报', from: 'in-owner', todo: '汇总本周数据' }, watch: [] }) }) },
      accept: (input) => acceptInput({ writer, ledger, yuan }, input),
    });
    closers.push(async () => { pulse.stop(); });
    const beat = () => { yuan.report(clock.ms); return yuan.settled(); };
    const say = async (body: string) => { acceptInput({ writer, ledger, yuan }, { source: 'chat', via: 'web', text: body }); await yuan.settled(); };
    const replies = () => readArchive(dataDir, config.agent.device_id).filter((e) => e.type === 'assistant_message' && !e.conv).map((e) => e.text);
    const back = () => db.prepare("SELECT processed FROM inbound WHERE source='bot'").pluck().get() as number | undefined;
    const sent = () => (db.prepare("SELECT COUNT(*) AS n FROM effects WHERE kind='channel_send'").get() as { n: number }).n;
    const mains = () => fake.requests.filter((q) => q.body.includes('"assign_bot"')).map((q) => q.body);
    return { ledger, clock, yuan, pulse, main, bot, assign, beat, say, replies, back, sent, mains };
  }

  it.each(['交回结果', '来问'])('夜里专岗%s：不叫醒元、不发给主人；早上 08:00 说一次', async (kind) => {
    const r = await rig('2026-12-02T23:00:00');
    r.main.push(r.assign, { text: 'NO_REPLY' });
    if (kind === '来问') r.bot.push({ text: '', toolCalls: [{ name: 'ask_yuan', arguments: { question: '周报给谁看' }, id: 'c-ask' }] }, { text: '等回话' });
    else r.bot.push({ text: '草稿写好了' });
    await r.pulse.tick(); await r.yuan.settled();
    await waitFor(async () => { await r.yuan.settled(); return r.back() !== undefined; });
    // 看板「先做过的」认得出这件派出去了，带着票的状态。
    expect(doneSince(r.ledger, at('2026-12-02T00:00:00'))).toMatchObject([{ title: '起草周报', state: expect.any(String) }]);
    r.clock.ms += 60 * MIN; await r.beat();
    expect(r.back()).toBe(0);
    expect(r.mains()).toHaveLength(2);
    expect(r.replies()).toEqual([]);
    expect(r.sent()).toBe(0);
    r.main.push({ text: '周报的事跟你说一声' });
    r.clock.ms = at('2026-12-03T08:00:00').getTime(); await r.beat();
    expect(r.replies()).toEqual(['周报的事跟你说一声']);
    // 交回结果时附一句来历，让元头一句点明是它先做的；来问的那段不带。
    if (kind === '交回结果') expect(r.mains().at(-1)).toContain('自己先做的');
    r.clock.ms += MIN; await r.beat();
    expect(r.replies()).toHaveLength(1);
  }, 30_000);

  it('夜里压着时主人忽然说话：当场回他，他醒着，专岗的话并在这一轮里', async () => {
    const r = await rig('2026-12-02T23:00:00');
    r.main.push(r.assign, { text: 'NO_REPLY' });
    r.bot.push({ text: '草稿写好了-专岗原话' });
    await r.pulse.tick();
    await waitFor(async () => { await r.yuan.settled(); return r.back() !== undefined; });
    r.clock.ms = at('2026-12-03T02:00:00').getTime();
    r.main.push({ text: '在，周报草稿也好了' });
    await r.say('在吗');
    expect(r.replies()).toEqual(['在，周报草稿也好了']);
    expect(r.mains()).toHaveLength(3);
    expect(r.mains().at(-1)).toContain('草稿写好了-专岗原话');
    expect(r.back()).toBe(1);
  }, 30_000);

  it('白天晨报快到、专岗的话压着时主人说话：只回他那句，专岗的话仍压着', async () => {
    const r = await rig('2026-12-02T10:00:00');
    r.ledger.db.prepare("INSERT INTO schedules (id,name,kind,at,prompt,enabled,next_at,created_at,updated_at) VALUES ('s1','晨报','once',?,'p',1,?,'x','x')")
      .run(at('2026-12-02T10:05:00').toISOString(), at('2026-12-02T10:05:00').toISOString());
    r.main.push(r.assign, { text: '周报交给运营了' });
    r.bot.push({ text: '草稿写好了-专岗原话' });
    await r.pulse.tick();
    await waitFor(async () => { await r.yuan.settled(); return r.back() !== undefined; });
    r.main.push({ text: '在' });
    await r.say('在吗');
    expect(r.replies()).toEqual(['周报交给运营了', '在']);
    expect(r.mains().at(-1)).not.toContain('草稿写好了-专岗原话');
    expect(r.back()).toBe(0);
  }, 30_000);

  it('他自己让专岗做的，夜里交回照旧马上说', async () => {
    const r = await rig('2026-12-03T01:00:00');
    const gate = createGate();
    r.main.push(r.assign, { text: '交给运营了' });
    r.bot.push({ text: '草稿写好了', gate });
    await r.say('让运营起草周报');
    // 过了半小时他没再说话，算睡了。
    r.clock.ms = at('2026-12-03T02:00:00').getTime();
    r.main.push({ text: '运营交来了' });
    gate.release();
    await waitFor(async () => { await r.yuan.settled(); return r.replies().length === 2; });
    expect(r.replies()).toEqual(['交给运营了', '运营交来了']);
  }, 30_000);

  it('白天交给专岗、元只回 NO_REPLY：补的那句说得出交给了哪个专岗', async () => {
    const r = await rig('2026-12-02T10:00:00');
    r.main.push(r.assign, { text: 'NO_REPLY' });
    r.bot.push({ text: '草稿写好了' });
    await r.pulse.tick(); await r.yuan.settled();
    expect(r.replies()[0]).toBe('「起草周报」已交给「运营」，先做：汇总本周数据；结果回来再交代。');
  }, 30_000);
});
