// 主人只是应一声：前台开跑前问一次判断者，判是就由 core 点 👍，不进前台。
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileLine, folderLine, type AssistantMessage } from '@yuan/shared';
import { jevJudge, type AckInput, type AckJudge } from '../src/agent/ack.ts';
import { yuanFixture } from './agent-helpers.ts';
import { until } from './fakes/fake-sink.ts';

const DONE = '已经派出去了，做完告诉你。';
const usage = { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 };

/** 按主人那句定概率的判断者；记下每次收到的输入。 */
function stub(p: number | ((i: AckInput, n: number) => number) | 'throw' | 'hang') {
  const inputs: AckInput[] = [];
  const judge: AckJudge = { name: 'stub', judge: async (input, signal) => {
    inputs.push(input);
    if (p === 'throw') throw new Error('炸了');
    if (p === 'hang') await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('超时')), { once: true }));
    return { p: typeof p === 'function' ? p(input, inputs.length) : p as number, provider: 'stub', model: 'stub-1', usage };
  } };
  return { judge, inputs };
}

/** 元先答一句，主人再回 owner。 */
async function setup(judge: AckJudge | null) {
  const f = yuanFixture({ ackJudge: judge });
  f.fake.plan.push({ text: DONE });
  const first = f.say('帮我查一下这个仓库里构建为什么挂了', 'telegram'); await f.yuan.settled();
  const episode = (f.ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?').get(first.event_id) as { episode_id: string }).episode_id;
  const db = f.ledger.db;
  const ticket = (id: string, status: string, outcome: string | null = null, accepted = false) =>
    db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id,accepted_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, `任务${id}`, '目标', status, outcome, '{}', 'x', 'x', episode, accepted ? 'x' : null);
  const owner = async (text: string, reply = '收到。') => { f.fake.plan.push({ text: reply }); const m = f.say(text, 'telegram'); await f.yuan.settled(); return m; };
  const reactions = () => f.replies().filter((e): e is AssistantMessage => e.type === 'assistant_message' && e.reaction_to !== undefined);
  const logText = () => { const dir = join(f.dataDir, 'logs'); return readdirSync(dir).map(n => readFileSync(join(dir, n), 'utf8')).join(''); };
  return { ...f, first, episode, ticket, owner, reactions, logText };
}

describe('判是：点 👍，不进前台', () => {
  it('元说完活派出去了，主人回「好的」：前台一次没问，点在他那句上，渠道带 react_to', async () => {
    const s = stub(0.9);
    const f = await setup(s.judge);
    const m = await f.owner('好的');
    expect(f.fake.requests).toHaveLength(1);
    expect(s.inputs).toEqual([{ said: DONE, owner: '好的' }]);
    expect(f.reactions().at(-1)).toMatchObject({ text: '👍', reaction_to: m.event_id });
    expect(f.sends().at(-1)).toMatchObject({ text: '👍', react_to: m.event_id });
    expect(f.turns().at(-1)?.status).toBe('replied');
    expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE role='ack'").get()).toEqual({ n: 1 });
    expect(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM inbound WHERE processed=0').get()).toEqual({ n: 0 });
    expect(f.logText()).toContain('"type":"ack_gate"');
  });

  it('元上一句是点的表情：said 取表情之前真说出口的那句', async () => {
    const s = stub((_, n) => n === 2 ? 0.9 : 0.3);
    const f = await setup(s.judge);
    await f.owner('嗯', '👍'); // 判 0.3，前台自己点了个表情
    expect(f.reactions()).toHaveLength(1);
    await f.owner('好的');
    expect(s.inputs.map(i => i.said)).toEqual([DONE, DONE]);
    expect(f.reactions()).toHaveLength(2);
  });
});

describe('判不是、判不了：照常交给前台', () => {
  it.each([['p 0.3', 0.3], ['抛错', 'throw']] as const)('%s', async (_, p) => {
    const f = await setup(stub(p).judge);
    await f.owner('好的', '那就这样。');
    expect(f.fake.requests).toHaveLength(2);
    expect(f.reactions()).toHaveLength(0);
    expect(f.replies().at(-1)).toMatchObject({ text: '那就这样。' });
  });

  it('判了 1.5 秒还没回：当没判', async () => {
    const f = await setup(stub('hang').judge);
    await f.owner('好的', '那就这样。');
    expect(f.fake.requests).toHaveLength(2);
    expect(f.replies().at(-1)).toMatchObject({ text: '那就这样。' });
    expect(f.logText()).toContain('"type":"ack_failed"');
  });

  it('判的时候主人又说了话：这一轮交给前台，不点赞', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const inputs: AckInput[] = [];
    const judge: AckJudge = { name: 'slow', judge: async (input) => { inputs.push(input); await gate; return { p: 0.9, provider: 'stub', model: 's', usage }; } };
    const f = await setup(judge);
    f.fake.plan.push({ text: '好，两件都记下了。' });
    f.say('好的');
    await until(() => inputs.length === 1);
    f.say('另外再帮我看下日志');
    release();
    await f.yuan.settled();
    expect(f.reactions()).toHaveLength(0);
    expect(f.replies().at(-1)).toMatchObject({ text: '好，两件都记下了。' });
  });
});

describe('这些情形不问判断者', () => {
  const quiet = async (f: Awaited<ReturnType<typeof setup>>, s: ReturnType<typeof stub>, text = '好的') => {
    await f.owner(text, '继续。');
    expect(s.inputs).toHaveLength(0);
    expect(f.fake.requests).toHaveLength(2);
    expect(f.reactions()).toHaveLength(0);
  };
  const fresh = async () => { const s = stub(0.9); return { s, f: await setup(s.judge) }; };

  it('超过 12 个字', async () => { const { s, f } = await fresh(); await quiet(f, s, '好的，我知道了，谢谢你啦啦啦啦'); });
  it('带文件或文件夹', async () => {
    const a = await fresh(); await quiet(a.f, a.s, fileLine('/a'));
    const b = await fresh(); await quiet(b.f, b.s, folderLine('/a'));
  });
  it('定时轮', async () => {
    const { s, f } = await fresh();
    f.fake.plan.push({ text: '到点了。' });
    f.tick('晨报', '好的'); await f.yuan.settled();
    expect(s.inputs).toHaveLength(0);
  });
  it('这件事有一条在等主人答复的事', async () => {
    const { s, f } = await fresh();
    f.ledger.db.prepare("INSERT INTO waits (id,episode_id,inbound_id,turn_id,title,missing,status,asked_at) VALUES ('w1',?,?,'t','事','缺什么','open',?)").run(f.episode, f.first.event_id, new Date().toISOString());
    await quiet(f, s);
  });
  it('有一条待批的权限', async () => {
    const { s, f } = await fresh();
    f.ledger.db.prepare("INSERT INTO brain_permissions(id,short_code,brain,channel,turn_id,tool,detail,status,created_at) VALUES ('p1','ab12','claude','web',NULL,'Bash','ls','pending','x')").run();
    await quiet(f, s);
  });
  it('这件事里有开着的审批卡', async () => {
    const { s, f } = await fresh();
    f.ticket('t1', 'running');
    f.ledger.db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status) VALUES ('ap1','t1','x','y','pending')").run();
    f.ledger.db.prepare("INSERT INTO inbox_items (id,kind,ref_id,body,status) VALUES ('in1','approval','ap1','批不批','open')").run();
    await quiet(f, s);
  });
  it('这件事里有开着的提问卡', async () => {
    const { s, f } = await fresh();
    f.ticket('t1', 'running');
    f.ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES ('a1','t1','s1','codex','mac','running')").run();
    f.ledger.db.prepare("INSERT INTO delegations (id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES ('d1','o1','t1','a1','选哪个','escalated','x')").run();
    f.ledger.db.prepare("INSERT INTO inbox_items (id,kind,ref_id,body,status) VALUES ('in2','question','d1','选哪个','open')").run();
    await quiet(f, s);
  });
  it('这件事里有等验收的票：他回「可以」是在验收', async () => {
    const { s, f } = await fresh();
    f.ticket('t1', 'ended', 'done');
    await quiet(f, s, '可以');
  });
});

describe('验收的票挡不挡', () => {
  const report = (f: Awaited<ReturnType<typeof setup>>, ticketId: string) => {
    const db = f.ledger.db;
    db.prepare("INSERT INTO report_facts (id,op_id,ticket_id,category,at,reported_at) VALUES (1,'r1',?,'done',1,1)").run(ticketId);
    db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at) VALUES ('rep1','report','thr-main','汇报',1,'x')").run();
    db.prepare("INSERT INTO report_batches (op_id,inbound_id,thread_id,fact_ids,text) VALUES ('rb1','rep1','thr-main','[1]','汇报')").run();
  };
  // 汇报要落在主人上一句之后：先做汇报，再让他回。
  const elsewhere = (f: Awaited<ReturnType<typeof setup>>, id: string, status: string, outcome: string | null, accepted = false) =>
    f.ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id,accepted_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, `任务${id}`, '目标', status, outcome, '{}', 'x', 'x', 'other-episode', accepted ? 'x' : null);

  it('主人上一句之后汇报过、等着验收：不问；回「好的」进前台', async () => {
    const s = stub(0.9); const f = await setup(s.judge);
    elsewhere(f, 'old', 'ended', 'done'); report(f, 'old');
    await f.owner('好的', '收下了。');
    expect(s.inputs).toHaveLength(0);
    expect(f.reactions()).toHaveLength(0);
  });
  it('更早汇报的不挡：照常问', async () => {
    const s = stub(0.9); const f = await setup(s.judge);
    elsewhere(f, 'old', 'ended', 'done'); report(f, 'old');
    f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at) VALUES ('chat2','chat','thr-main','先放着',1,'x')").run();
    await f.owner('好的');
    expect(s.inputs).toHaveLength(1);
    expect(f.reactions()).toHaveLength(1);
  });
  it('已经验收的不挡', async () => {
    const s = stub(0.9); const f = await setup(s.judge);
    f.ticket('t1', 'ended', 'done', true);
    await f.owner('好的');
    expect(s.inputs).toHaveLength(1);
  });
});

describe('jevJudge', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const c of closers.splice(0)) await c(); });
  async function jev(reply: { status: number; body: unknown }) {
    const seen: { auth: string | undefined; body: { model: string; state: string; questions: Record<string, { type: string }> } }[] = [];
    const server = createServer((req, res) => {
      let raw = ''; req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => { seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) }); res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body)); });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }));
    return { seen, judge: jevJudge({ model: 'jev-1', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: 'k1' }) };
  }

  it('noul 的概率当 p；带上元上一句和主人这句', async () => {
    const j = await jev({ status: 200, body: { model: 'jev-1', usage: { input_tokens: 300, output_tokens: 5 }, answers: { ack: { type: 'noul', noul: 0.83 } } } });
    const r = await j.judge.judge({ said: DONE, owner: '好的' }, AbortSignal.timeout(2000));
    expect(r).toMatchObject({ p: 0.83, provider: 'jev', model: 'jev-1', usage: { input: 300, output: 5 } });
    expect(j.seen[0]?.auth).toBe('Bearer k1');
    expect(j.seen[0]?.body.state).toContain(DONE);
    expect(j.seen[0]?.body.state).toContain('好的');
    expect(j.seen[0]?.body.questions['ack']?.type).toBe('noul');
  });
  it('非 2xx 抛错', async () => {
    const j = await jev({ status: 503, body: { error: 'busy' } });
    await expect(j.judge.judge({ said: '', owner: '好的' }, AbortSignal.timeout(2000))).rejects.toThrow(/503/);
  });
});
