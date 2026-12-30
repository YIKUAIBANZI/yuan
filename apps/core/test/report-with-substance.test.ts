// 中途汇报要有内容：做完一步才开口、在问就把问题带上，看板认得出哪几句是中途汇报。
import { afterEach, expect, it, vi } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { Yuan } from '../src/agent/yuan.ts';
import { REPORT_DEDUP_MS, REPORT_INTERVAL_MS, stageReports } from '../src/ledger/reports.ts';
import { fixture } from './m3-fixture.ts';
import { planned } from './plan-step.ts';
import { present, testConfig } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const close of closers.splice(0).reverse()) await close(); });

const T0 = Date.UTC(2026, 11, 1, 2);
const MIN = 60_000;
type F = ReturnType<typeof fixture>;
const texts = (f: F) => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").all() as { body: string }[]).map((r) => r.body);
const running = (f: F) => f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
/** 换一个工人接着做：同一张票同一会话多一轮。 */
function redispatch(f: F, id: string) {
  const a = f.latest();
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'running')").run(id, a.ticket_id, a.session_id, a.worker, a.node_id);
}
function clocked() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const f = fixture();
  running(f);
  return {
    f,
    at: (ms: number) => { vi.setSystemTime(T0 + ms); },
    tick: () => { stageReports(f.ledger, Date.now()); },
    plan: (finished: string[], next?: string, todo?: string[]) => planned(f, f.ticket.id, finished, { ...(next !== undefined && { next }), ...(todo && { todo }) }),
  };
}

it('工人一直在动但没做完步骤：过几个间隔一条也不发', () => {
  const { f, at, tick, plan } = clocked();
  for (let i = 0; i < 4; i++) {
    at(i * REPORT_INTERVAL_MS);
    f.tickets.event(f.latest().id, 'tool_call', { title: `读文件 ${i}` });
    f.tickets.event(f.latest().id, 'message_chunk', { content: { text: '还在看' } });
    plan([], '看代码', ['改代码']);
    tick();
  }
  expect(texts(f)).toEqual([]);
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM report_facts WHERE reported_at IS NULL').get()).toEqual({ n: 0 });
});

it('做完一步：到点发一条，写明刚做完什么、接着做什么、到第几步', () => {
  const { f, at, tick, plan } = clocked();
  plan(['看代码'], '改代码', ['跑测试']);
  at(REPORT_INTERVAL_MS - 1); tick();
  expect(texts(f)).toEqual([]);
  at(REPORT_INTERVAL_MS); tick();
  expect(texts(f)).toEqual(['1 个任务：task 在执行；刚做完「看代码」，接着「改代码」（1/3）。']);
});

it('说过的步骤不再说：清单重交不开口，再做完一步只说这一步', () => {
  const { f, at, tick, plan } = clocked();
  plan(['看代码'], '改代码');
  at(REPORT_INTERVAL_MS); tick();
  at(REPORT_INTERVAL_MS + MIN); plan(['看代码'], '改代码');
  at(3 * REPORT_INTERVAL_MS); tick();
  expect(texts(f)).toHaveLength(1);
  plan(['看代码', '改代码'], '跑测试'); tick();
  expect(texts(f).slice(1)).toEqual(['1 个任务：task 在执行；刚做完「改代码」，接着「跑测试」（2/3）。']);
});

it('换派工后重列清单：前一次说过的同名步骤不重说', () => {
  const { f, at, tick, plan } = clocked();
  plan(['看代码'], '改代码');
  at(REPORT_INTERVAL_MS); tick();
  at(2 * REPORT_INTERVAL_MS);
  redispatch(f, 'asg-again');
  plan(['看代码'], '改代码'); tick();
  expect(texts(f)).toHaveLength(1);
  at(3 * REPORT_INTERVAL_MS); plan(['看代码', '改代码']); tick();
  expect(texts(f).slice(1)).toEqual(['1 个任务：task 在执行；刚做完「改代码」（2/2）。']);
});

it('一次做完好几步：只列最后 3 个，再说一共几步', () => {
  const { f, at, tick, plan } = clocked();
  plan(['一', '二', '三', '四'], '五');
  at(REPORT_INTERVAL_MS); tick();
  expect(texts(f)).toEqual(['1 个任务：task 在执行；刚做完「二」「三」「四」等 4 步，接着「五」（4/5）。']);
});

it('工人在问：汇报带问题原话，两个不同问题各说一次，同一个问题 5 分钟内不重复；任务面板那句不带问题', () => {
  const { f, at, tick } = clocked();
  let n = 0;
  /** 工人停下来问主人一句：上一张提问卡收掉，出一张新的。 */
  const ask = (question: string) => {
    const db = f.ledger.db; const id = `q${++n}`;
    redispatch(f, `asg-${id}`);
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE kind='question'").run();
    db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES(?,?,?,?,?,'escalated',?)").run(id, `question:asg-${id}`, f.ticket.id, `asg-${id}`, question, new Date().toISOString());
    db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'question',?,'{}','open',?)").run(`inbox-${id}`, id, new Date().toISOString());
    db.prepare("UPDATE tickets SET status='waiting_user',updated_at=? WHERE id=?").run(new Date().toISOString(), f.ticket.id);
    tick();
  };
  const said = (question: string) => `1 个任务：task 工人在问你问题，等你回答；问的是：${question}。`;
  ask('用哪个数据库？\nA. SQLite；B. Postgres');
  at(MIN); ask('端口用 7788 还是 8765');
  at(2 * MIN); ask('端口用 7788 还是 8765');
  expect(texts(f)).toEqual([said('用哪个数据库？ A. SQLite，B. Postgres'), said('端口用 7788 还是 8765')]);
  const view = present(f.tickets.view(f.ticket.id));
  expect(view.waiting_on).toBe('question');
  expect(view.wording.confirmed).toBe('工人在问你问题，等你回答');
  at(2 * MIN + REPORT_DEDUP_MS); ask('端口用 7788 还是 8765');
  expect(texts(f)).toHaveLength(3);
});

const another = (f: F, title: string) => f.tickets.dispatch(`dispatch:${title}`, { title, goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id;
/** 某张票的工人停下来问主人一句。 */
function asks(f: F, ticketId: string, question: string) {
  const db = f.ledger.db; const assignment = present(f.tickets.latest(ticketId)).id; const at = new Date().toISOString();
  db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES(?,?,?,?,?,'escalated',?)").run(`q-${ticketId}`, `question:${assignment}`, ticketId, assignment, question, at);
  db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'question',?,'{}','open',?)").run(`inbox-${ticketId}`, `q-${ticketId}`, at);
  db.prepare("UPDATE tickets SET status='waiting_user',updated_at=? WHERE id=?").run(at, ticketId);
}

it('没答的问题不跟着别的票的进展再说一遍', () => {
  const { f, at, tick } = clocked();
  const other = another(f, '另一张');
  asks(f, f.ticket.id, '端口用哪个？'); tick();
  at(REPORT_INTERVAL_MS);
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(other);
  planned(f, other, ['看代码'], { next: '改代码' }); tick();
  // 进展的间隔从头一次有动静算起。
  at(2 * REPORT_INTERVAL_MS); tick();
  expect(texts(f)).toHaveLength(2);
  expect(texts(f)[1]).toContain('另一张');
  expect(texts(f)[1]).not.toContain('端口用哪个');
  expect(texts(f)[1]).not.toContain('task');
});

it('两张票同时在问：问题都说，但不挂选项', () => {
  const { f, tick } = clocked();
  asks(f, f.ticket.id, '端口用哪个？ [[7788]] [[8765]]');
  asks(f, another(f, '另一张'), '汇报放图吗？ [[改]] [[保持原样]]');
  tick();
  const [said] = texts(f);
  expect(said).toContain('端口用哪个'); expect(said).toContain('汇报放图吗');
  expect(said).not.toContain('[['); expect(said).not.toContain('保持原样');
});

it('GET /api/messages：在等主人的汇报标 waiting；搭车收口的开工不算说到', async () => {
  const f = fixture();
  running(f);
  await f.auth();
  const { yuan } = talking(f);
  const other = another(f, '刚开工的');
  f.tickets.event(present(f.tickets.latest(other)).id, 'init_verified', {});
  asks(f, f.ticket.id, '端口用哪个？');
  yuan.report(Date.now()); await yuan.settled();
  const all = ((await (await f.req('/api/messages')).json()) as MessagesResponse).messages.flatMap((m) => m.type === 'assistant_message' ? [m] : []);
  const said = present(all.at(-1));
  expect(said.text).not.toContain('刚开工的');
  expect(said.report_about).toEqual([{ id: f.ticket.id, kind: 'waiting' }]);
});

/** 带假模型的元：说出它看到的和回的话。 */
function talking(f: F) {
  const fake = startInProcessFakeLLM();
  f.config.providers = testConfig(f.d, fake.baseUrl).providers;
  f.config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  const yuan = new Yuan({ dataDir: f.d, ledger: f.ledger, config: f.config, writer: f.writer, env: f.env, emit: () => {}, voiceModel: null, fillModel: async () => '{"ops":[]}', activityModel: async () => '{"title":null,"result":null}' });
  closers.push(async () => { await yuan.close(); await fake.close(); });
  const say = async (text: string) => { f.ledger.recordUser(f.writer.user(text)); yuan.kick(); await yuan.settled(); };
  return { fake, yuan, say };
}

it('GET /api/messages：中途汇报带 report_about，做完的汇报和元自己回主人的话不带', async () => {
  const f = fixture();
  running(f);
  await f.auth();
  const { fake, yuan, say } = talking(f);
  const messages = async () => ((await (await f.req('/api/messages')).json()) as MessagesResponse).messages.flatMap((m) => m.type === 'assistant_message' ? [m] : []);
  const publish = async () => { yuan.report(Date.now()); await yuan.settled(); };

  planned(f, f.ticket.id, ['看代码'], { at: Date.now() - 2 * REPORT_INTERVAL_MS });
  await publish();
  // 做完的那条由元看过结果再开口。
  fake.plan.push({ text: '那件做完了' });
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',updated_at=? WHERE id=?").run(new Date().toISOString(), f.ticket.id);
  await publish();
  fake.plan.push({ text: '在呢' });
  await say('在吗');

  const all = await messages();
  const progress = present(all.find((m) => m.text.includes('刚做完「看代码」')));
  const done = present(all.find((m) => m.text === '那件做完了'));
  const answer = present(all.find((m) => m.text === '在呢'));
  expect(progress.report_about).toEqual([{ id: f.ticket.id, kind: 'progress' }]);
  expect(done.report_about).toBeUndefined();
  expect(answer.report_about).toBeUndefined();
});

it('元看到的任务行：工人在问主人时带问的那句，答完就没有', async () => {
  const f = fixture();
  running(f);
  const { fake, say } = talking(f);
  const db = f.ledger.db;
  db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES('q1','question:q1',?,?,'端口用哪个？','escalated','x')").run(f.ticket.id, f.latest().id);
  db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('inbox-q1','question','q1','{}','open','x')").run();
  fake.plan.push({ text: '在问端口' }, { text: '知道了' });
  await say('那个任务怎么样了');
  const seen = (i: number) => present(fake.requests[i]).body;
  // 任务行本身是 JSON，在请求体里又转义了一层。
  expect(seen(0)).toContain('\\"在问主人\\":\\"端口用哪个？\\"');
  db.prepare("UPDATE inbox_items SET status='resolved'").run();
  await say('好');
  const last = seen(fake.requests.length - 1);
  expect(last.slice(last.lastIndexOf(f.ticket.id))).not.toContain('在问主人');
});
