// 工人没问主人、先做了的选择：当场说一声，工人不停，主人能一点就改。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { taskTranscript, type MessagesResponse, type WorkerEvent, type WorkerResult, type WorkerStart } from '@yuan/shared';
import { Yuan } from '../src/agent/yuan.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { fixture } from './m3-fixture.ts';
import { present, testConfig, waitFor } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

const line = (did: string, why = '', instead = '') => `YUAN_CHOICE: ${JSON.stringify({ did, ...(why && { why }), ...(instead && { instead }) })}`;
const CHOICE = line('下载列表按时间排了，没按名称', '因为你多半找最近的。', '[改成按名称]');
const SAID = '「task」：下载列表按时间排了，没按名称，因为你多半找最近的。接着往下做。\n[[改成按名称]]';

async function rig() {
  let input!: WorkerStart; let done!: (r: WorkerResult) => void;
  const f = fixture('cancel', async (i) => {
    input = i; i.onSpawn(process.pid, 'x'); i.onSession('s1'); i.onEvent('init_verified', {});
    return { pid: process.pid, command: 'x', result: new Promise<WorkerResult>((r) => { done = r; }), cancel: async () => {}, kill: async () => {} };
  });
  const fake = startInProcessFakeLLM();
  f.config.providers = testConfig(f.d, fake.baseUrl).providers;
  f.config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  const yuan = new Yuan({ dataDir: f.d, ledger: f.ledger, config: f.config, writer: f.writer, env: f.env, emit: () => {}, voiceModel: null, fillModel: async () => '{"ops":[]}', activityModel: async () => '{"title":null,"result":null}' });
  closers.push(async () => { await yuan.close(); await fake.close(); });
  await f.auth();
  const start = async () => { await f.execute('start_assignment'); return input; };
  /** 工人说话是一小块一小块到的。 */
  const say = (text: string) => { for (const c of text.match(/[\s\S]{1,7}/g) ?? []) input.onEvent('message_chunk', { content: { text: c } }); };
  const act = () => input.onEvent('tool_call', { title: '接着干' });
  const drain = async () => { yuan.kick(); await yuan.settled(); };
  const messages = async () => ((await (await f.req('/api/messages')).json()) as MessagesResponse).messages.flatMap((m) => m.type === 'assistant_message' ? [m] : []);
  const finish = async (lastMessage: string) => {
    done({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => f.ledger.db.prepare("SELECT 1 FROM inbound WHERE source='worker'").get() !== undefined);
  };
  const workerBody = () => JSON.parse((f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker'").get() as { body: string }).body) as { choices?: string[]; worker_claim: { text: string } };
  const logs = () => readdirSync(join(f.d, 'logs')).map((name) => readFileSync(join(f.d, 'logs', name), 'utf8')).join('');
  /** 动手做别的。 */
  const work = () => input.onEvent('tool_result', { toolCallId: 'w', title: 'Write', rawInput: { file_path: 'a.html' } });
  return { f, fake, yuan, work, input: () => input, start, say, act, drain, messages, finish, workerBody, logs };
}

it.each(['phase', 'mute', 'all_done'] as const)('汇报方式是 %s：工人动手接着做，主人当场就收到那一句，原样带改法', async (mode) => {
  const r = await rig();
  r.f.ledger.db.prepare('UPDATE tickets SET report_mode=?').run(mode);
  await r.start();
  r.say(`先排列表\n${CHOICE}\n`);
  await r.drain();
  // 话还没说完，不抢着转告半句。
  expect(await r.messages()).toEqual([]);
  r.act(); await r.drain();
  const said = await r.messages();
  expect(said.map((m) => m.text)).toEqual([SAID]);
  expect(said[0]?.report_about).toEqual([{ id: r.f.ticket.id, kind: 'choice' }]);
  // 原样发：没有请模型改写。工人还在跑。
  expect(r.fake.requests).toEqual([]);
  expect(r.f.latest().status).toBe('running');
  expect(r.f.tickets.get(r.f.ticket.id)?.status).toBe('running');
});

// 形状抄自 claude-agent-acp 的真实事件：命令先到、做完另来一条，做完那条不带命令。
it.each([
  ['单引号', `echo '${CHOICE}'`],
  ['双引号，后面接着别的命令', `echo "${CHOICE.replaceAll('"', '\\"')}" && mkdir -p test`],
])('工人用命令说的选择（%s）：动手做下一件就转告主人，一次', async (_name, command) => {
  const r = await rig(); await r.start();
  const update = (payload: object) => r.input().onEvent('tool_result', { toolCallId: 't1', ...payload });
  r.input().onEvent('tool_call', { toolCallId: 't1', title: 'Terminal', rawInput: {} });
  update({ title: command, rawInput: { command } }); update({ rawInput: { command, description: '说一声' } });
  await r.drain();
  expect(await r.messages()).toEqual([]);
  update({ status: 'completed' }); r.work(); r.work(); await r.drain();
  expect((await r.messages()).map((m) => m.text)).toEqual([SAID]);
});

it('Codex 的命令在 tool_call 里就带全了：一样认得', async () => {
  const r = await rig(); await r.start();
  r.input().onEvent('tool_call', { toolCallId: 't1', rawInput: { command: ['/bin/zsh', '-lc', `echo '${CHOICE}'`] } });
  r.input().onEvent('tool_result', { toolCallId: 't1', status: 'completed' });
  r.work(); await r.drain();
  expect((await r.messages()).map((m) => m.text)).toEqual([SAID]);
});

it.each(['写在一条命令里', '分两条命令'])('一次想好的两处（%s）：合成一条说，改法排在一起', async (how) => {
  const r = await rig(); await r.start();
  const both = [line('默认全部收起', '一屏能扫完', '改成全部展开'), line('费用排在最后', '', '费用提到最前')].map((l) => `echo '${l}'`);
  for (const [i, command] of (how === '分两条命令' ? both : [both.join('\n')]).entries()) {
    r.input().onEvent('tool_result', { toolCallId: `t${i}`, rawInput: { command } });
    r.input().onEvent('tool_result', { toolCallId: `t${i}`, status: 'completed' });
    await r.drain();
  }
  r.work(); await r.drain();
  expect((await r.messages()).map((m) => m.text)).toEqual(['「task」：先定了 2 处。\n- 默认全部收起，因为一屏能扫完。\n- 费用排在最后。\n接着往下做。\n[[改成全部展开]] [[费用提到最前]]']);
});

it('命令里只是提到这个标记（搜代码、写文件）：不当成选择', async () => {
  const r = await rig(); await r.start();
  for (const [i, command] of [`grep -rn 'YUAN_CHOICE: {' src`, `cat > a.txt <<'E'\n${CHOICE}\nE`].entries()) {
    r.input().onEvent('tool_result', { toolCallId: `t${i}`, rawInput: { command } });
    r.input().onEvent('tool_result', { toolCallId: `t${i}`, status: 'completed' });
  }
  await r.drain();
  expect(await r.messages()).toEqual([]);
});

it('续跑时重放同一句：不重说；另一个选择照说，没给原因和改法的就只说做法', async () => {
  const r = await rig(); await r.start();
  r.say(`${CHOICE}\n`); r.act();
  r.say(`${CHOICE}\n`); r.act();
  r.say(`${line('按钮放右上角了')}\n`); r.act();
  await r.drain();
  expect((await r.messages()).map((m) => m.text)).toEqual([SAID, '「task」：按钮放右上角了。接着往下做。']);
});

it('这一轮到头了才说完的那句：照样转告，不说「接着往下做」', async () => {
  const r = await rig(); await r.start();
  const last = `改好了\n${CHOICE}`;
  r.say(last); await r.finish(last); await r.drain();
  expect((await r.messages()).map((m) => m.text)).toContain(SAID.replace('接着往下做。', ''));
});

it('格式坏的那行不说，日志里写得出原因', async () => {
  const r = await rig(); await r.start();
  r.say('YUAN_CHOICE: {坏的\nYUAN_CHOICE: {"why":"没写做了什么"}\n'); r.act();
  await r.drain();
  expect(await r.messages()).toEqual([]);
  expect(r.logs().match(/worker_choice_invalid/g)).toHaveLength(2);
  expect(r.logs()).toContain('did');
});

it('专岗派的票：不直接对主人说，随交活结果交给专岗', async () => {
  const r = await rig();
  r.f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.for_ticket','tkt-bot')").run();
  await r.start();
  r.say(`${CHOICE}\n`); r.act(); await r.drain();
  expect(await r.messages()).toEqual([]);
  await r.finish('做完了');
  expect(r.workerBody().choices).toEqual([expect.stringContaining('下载列表按时间排了')]);
});

it('标记行只给 core 看：任务对话流、最终交代、「工人说」里都没有', async () => {
  const r = await rig(); await r.start();
  r.say(`先排列表\n${CHOICE}\n`); r.act();
  const last = `改好了\n\n${CHOICE}\n列表按时间排`;
  r.say(last); await r.finish(last);
  r.yuan.report(Date.now()); await r.yuan.settled();
  const events = r.f.ledger.db.prepare('SELECT * FROM worker_events ORDER BY id').all() as WorkerEvent[];
  const said = taskTranscript(events).flatMap((e) => e.kind === 'said' ? [e.text] : []).join('\n');
  expect(said).toContain('先排列表'); expect(said).toContain('列表按时间排');
  expect(said).not.toContain('YUAN_CHOICE');
  expect(r.workerBody().worker_claim.text).toContain('列表按时间排');
  expect(r.workerBody().worker_claim.text).not.toContain('YUAN_CHOICE');
  const reports = (r.f.ledger.db.prepare('SELECT text FROM report_batches').all() as { text: string }[]).map((x) => x.text).join('\n');
  expect(reports).toContain('工人说');
  expect(reports).not.toContain('YUAN_CHOICE');
});

it('主人点了改法：前台那一轮看得到是哪张票的哪个选择', async () => {
  const r = await rig(); await r.start();
  r.say(`${CHOICE}\n`); r.act(); await r.drain();
  r.fake.plan.push({ text: '好' });
  r.f.ledger.recordUser(r.f.writer.user('改成按名称')); await r.drain();
  const body = present(r.fake.requests.at(-1)).body;
  const row = body.slice(body.lastIndexOf(r.f.ticket.id), body.indexOf('steer_task 转给工人', body.lastIndexOf(r.f.ticket.id)) + 200);
  expect(row).toContain('工人先定下的选择');
  expect(row).toContain('下载列表按时间排了');
});

it('工人问主人时带现成选法：收件箱卡和汇报末尾挂钮，正文里没有方括号', async () => {
  const r = await rig(); await r.start();
  const ask = '除了汇报那块都做完了。你之前定过「汇报不挂文件」，这次想放一张图，改吗？';
  await r.finish(`别的都做完了\nYUAN_QUESTION: ${ask} [[改]] [[保持原样]]`);
  await r.f.execute('delegate_question');
  const card = present(listInbox(r.f.ledger).find((i) => i.kind === 'question'));
  expect(card.body).toEqual({ question: ask, options: ['改', '保持原样'] });
  r.yuan.report(Date.now()); await r.yuan.settled();
  const text = present((await r.messages()).at(-1)).text;
  expect(text.endsWith('\n[[改]] [[保持原样]]')).toBe(true);
  const body = text.slice(0, text.lastIndexOf('\n'));
  expect(body).toContain('改吗'); expect(body).not.toContain('[[');
});
