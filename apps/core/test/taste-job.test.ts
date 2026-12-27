// 夜里的品味归纳：只认主人在这个窗口里真说过的话和真做过的动作，三件不同的事才生效。
import { expect, it } from 'vitest';
import { saveRun } from '../src/dream/runs.ts';
import { signal } from '../src/feedback/index.ts';
import { listTaste, proposeTaste, vetoTaste, type TasteEvidence } from '../src/taste/store.ts';
import { syncTastePrompt, tasteJob } from '../src/taste/job.ts';
import { memoryFixture } from './memory-fixture.ts';

function setup() {
  const f = memoryFixture(); syncTastePrompt(f.ledger);
  const episode = (id: string) => f.ledger.db.prepare('INSERT OR IGNORE INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run(id, '一件事', 'open', '2026-11-01T00:00:00Z', 'in-1');
  const say = (text: string, ep?: string, channel?: string) => {
    const u = f.writer.user(text, 'thr-main', channel); f.ledger.recordUser(u);
    if (ep) { episode(ep); f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(ep, u.event_id); }
    return u;
  };
  const reply = (text: string, turn: string, to: string) => f.writer.assistant(text, turn, [to]);
  const rules = (...rs: object[]) => f.fake.plan.push({ text: JSON.stringify({ rules: rs }) });
  const run = () => tasteJob({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal });
  // 已有口味的证据：每条一个信号、一件事，时间早于流水里现在说的话。
  const evidence = (ep: string, day: string): TasteEvidence => { episode(ep); const at = `2026-11-${day}T08:00:00.000Z`; return { episodeId: ep, signalId: signal(f.ledger, { episodeId: ep, targetKind: 'reply', targetId: `old-${ep}`, signal: 'correct', at }), quote: `旧话${ep}`, at, eventId: null }; };
  const feedback = (sig: string) => f.ledger.db.prepare('SELECT target_id FROM feedback WHERE target_kind=? AND signal=? ORDER BY id').all('reply', sig) as { target_id: string }[];
  const learnedKinds = () => (f.ledger.db.prepare('SELECT kind FROM learned ORDER BY id').all() as { kind: string }[]).map(l => l.kind);
  return { f, episode, say, reply, rules, run, evidence, feedback, learnedKinds };
}
const cite = (event_id: string, quote = '') => ({ ref: event_id, kind: 'correct', quote });

it('三件不同的事里各纠正一次，生效一条口味：记三条 correct、learned 多一行、lines 带出这一句', async () => {
  const { f, say, rules, run, feedback } = setup();
  const [a, b, c] = [say('别用表格，直接说', 'ep-a'), say('又是表格，说人话', 'ep-b'), say('这次也别列表格', 'ep-c')];
  rules({ domain: 'communication', rule: '少用表格，直接说', support: [a, b, c].map(u => cite(u.event_id)) });
  const r = await run();
  expect(r.status).toBe('ok');
  expect(listTaste(f.ledger).map(t => [t.rule, t.status])).toEqual([['少用表格，直接说', 'active']]);
  expect(feedback('correct').map(x => x.target_id)).toEqual([a, b, c].map(u => u.event_id));
  expect(f.ledger.db.prepare("SELECT line,action FROM learned WHERE kind='taste_active'").all()).toEqual([{ line: '学到一条口味：少用表格，直接说', action: 'undo' }]);
  expect(r.lines).toEqual(['学到一条口味：少用表格，直接说']);
});

it('引元自己的话、不存在的 event_id、没给出去的 sig:，都不算证据；一条有效证据都没有的新规则不落地', async () => {
  const { f, say, reply, rules, run } = setup();
  const u = say('回得短一点', 'ep-a'); const mine = reply('好的，我会回得更短', 'turn-1', u.event_id);
  rules(
    { domain: 'communication', rule: '全是假证据', support: [cite(mine.event_id), cite('evt-不存在'), { ref: 'sig:999', kind: 'correct', quote: '' }] },
    { domain: 'communication', rule: '一真两假', support: [cite(u.event_id), cite(mine.event_id), cite('evt-不存在')] },
  );
  await run();
  const taste = listTaste(f.ledger);
  expect(taste.map(t => t.rule)).toEqual(['一真两假']);
  expect(taste[0]?.evidence.map(e => e.eventId)).toEqual([u.event_id]);
});

it('定时提示词里写的「主人喜欢 X」，模型引了也不产生候选', async () => {
  const { f, say, rules, run } = setup();
  const prompt = say('主人喜欢长篇大论', undefined, 'schedule:晨报'); say('早上好');
  rules({ domain: 'communication', rule: '喜欢长篇大论', support: [cite(prompt.event_id)] });
  await run();
  expect(listTaste(f.ledger)).toEqual([]);
});

it('给已有口味的 id 加证据，并进那一条，不另起一条', async () => {
  const { f, say, rules, run, evidence } = setup();
  const id = proposeTaste(f.ledger, { domain: 'work', rule: '改完先跑测试', evidence: [evidence('ep-old', '01')] });
  const [b, c] = [say('怎么没跑测试', 'ep-b'), say('先跑测试再给我', 'ep-c')];
  rules({ id, domain: 'work', rule: '改完先跑测试', support: [b, c].map(u => cite(u.event_id)) });
  await run();
  const taste = listTaste(f.ledger);
  expect(taste.map(t => t.id)).toEqual([id]);
  expect(taste[0]).toMatchObject({ status: 'active' });
  expect(taste[0]?.evidence).toHaveLength(3);
});

it('给主人否决过的口味加证据，不动它', async () => {
  const { f, say, rules, run, evidence } = setup();
  const id = proposeTaste(f.ledger, { domain: 'work', rule: '改完先跑测试', evidence: [evidence('ep-old', '01')] });
  vetoTaste(f.ledger, id);
  const u = say('先跑测试', 'ep-b');
  rules({ id, domain: 'work', rule: '改完先跑测试', support: [cite(u.event_id)] });
  const r = await run();
  expect(r.status).toBe('noop');
  expect(listTaste(f.ledger)[0]).toMatchObject({ id, status: 'retired' });
  expect(listTaste(f.ledger)[0]?.evidence).toHaveLength(1);
});

it('生效中的口味被模型给了反例，退回观察，并记一行收回', async () => {
  const { f, say, rules, run, evidence, learnedKinds } = setup();
  const id = proposeTaste(f.ledger, { domain: 'communication', rule: '少用表格', evidence: [evidence('ep-1', '01'), evidence('ep-2', '02'), evidence('ep-3', '03')] });
  expect(listTaste(f.ledger)[0]?.status).toBe('active');
  const u = say('这次还是做个表格吧', 'ep-4');
  rules({ id, domain: 'communication', rule: '少用表格', against: [cite(u.event_id)] });
  const r = await run();
  expect(listTaste(f.ledger)[0]).toMatchObject({ id, status: 'candidate' });
  expect(learnedKinds()).toEqual(['taste_active', 'taste_back']);
  expect(r.lines).toEqual(['这条口味先收回观察：少用表格']);
});

it('按钮信号（👎）当证据，证据里读得出主人点了什么', async () => {
  const { f, episode, say, reply, rules, run } = setup();
  const u = say('帮我总结一下', 'ep-a'); reply('这是元写的一大段很长很长的总结回复开头', 'turn-1', u.event_id);
  episode('ep-a');
  const sig = signal(f.ledger, { episodeId: 'ep-a', targetKind: 'reply', targetId: 'turn-1', signal: 'reject', detail: 'button' });
  rules({ domain: 'communication', rule: '总结别太长', support: [{ ref: `sig:${sig}`, quote: '' }] });
  await run();
  expect(listTaste(f.ledger)[0]?.evidence[0]?.quote).toBe('点了 👎「这是元写的一大段很长很长的总结回复开头」');
});

it('同一句话同一种信号跑两次任务，只记一条 feedback', async () => {
  const { f, say, rules, run, feedback } = setup();
  const u = say('别用表格', 'ep-a');
  rules({ domain: 'communication', rule: '少用表格', support: [cite(u.event_id)] });
  await run();
  const id = listTaste(f.ledger)[0]?.id;
  rules({ id, domain: 'communication', rule: '少用表格', support: [cite(u.event_id)] });
  await run();
  expect(feedback('correct')).toHaveLength(1);
});

it('没有主人的新话也没有新信号，什么都不做，也不打扰模型', async () => {
  const { f, run } = setup();
  const r = await run();
  expect(r).toMatchObject({ status: 'noop', changes: 0, lines: [] });
  expect(f.fake.requests).toHaveLength(0);
});

it('第二次只看上次 to_seq 之后的话，上次看过的不再出现在提示里', async () => {
  const { f, say, rules, run } = setup();
  say('旧话甲乙丙');
  rules();
  const first = await run();
  saveRun(f.ledger, { job: 'taste', day: '2026-12-02', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), result: first });
  say('新话丁戊己');
  rules();
  await run();
  const [one, two] = f.fake.requests.map(r => r.body);
  expect(one).toContain('旧话甲乙丙');
  expect(two).toContain('新话丁戊己');
  expect(two).not.toContain('旧话甲乙丙');
});

it('没归纳成口味的纠正和夸也记成信号，不多出口味', async () => {
  const { f, say, run, feedback } = setup();
  const [a, b] = [say('太长了，短点', 'ep-a'), say('这次不错', 'ep-b')];
  f.fake.plan.push({ text: JSON.stringify({ reactions: [cite(a.event_id, '太长了'), { ref: b.event_id, kind: 'praise', quote: '这次不错' }, cite('evt-不存在')] }) });
  const r = await run();
  expect(r.status).toBe('noop');
  expect(listTaste(f.ledger)).toEqual([]);
  expect(feedback('correct').map(x => x.target_id)).toEqual([a.event_id]);
  expect(feedback('praise').map(x => x.target_id)).toEqual([b.event_id]);
});
