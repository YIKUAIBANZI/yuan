// 标题和结果句：模型写的落上；写不出用步骤汇总、文件名和回话第一句，原话绝不当标题；被忘掉的话不在这两列里留转述。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeActivity } from '../src/activities/write.ts';
import { activityDetail, listActivities } from '../src/activities/view.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { forgetFixture } from './forget-fixture.ts';
import { waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30_000 * SLOW });
const bash = { text: '', toolCalls: [{ name: 'bash', arguments: { command: 'echo ok' } }] };
const ASK = '帮我看看磁盘为什么满了。看完告诉我';
const run = async (more: Parameters<typeof yuanFixture>[0]) => {
  const f = yuanFixture(more);
  f.fake.plan.push(bash, { text: '## 磁盘\n**日志**占了 30G。要不要清？' }); f.say(ASK); await f.yuan.settled();
  return f;
};
const fallback = { title: '运行了 1 条命令', result: '日志占了 30G' };
const only = (f: ReturnType<typeof yuanFixture>) => listActivities(f.ledger, 'main').items[0];

it('模型写的落上', async () => {
  const f = await run({ activityModel: async () => '```json\n{"title":"查磁盘为什么满","result":"日志占了 30G，问了要不要清"}\n```' });
  await waitFor(() => only(f)?.title === '查磁盘为什么满');
  expect(only(f)).toMatchObject({ result: '日志占了 30G，问了要不要清' });
});

it.each([
  ['抛错', async () => { throw new Error('模型挂了'); }],
  ['答非所问', async () => '好的，我来写'],
])('模型%s：标题是步骤汇总，结果是回话第一句', async (_name, activityModel) => {
  let called = false;
  const f = await run({ activityModel: async () => { called = true; return activityModel(); } });
  await waitFor(() => called);
  expect(only(f)).toMatchObject(fallback);
});

it.each([
  ['没配', { activityModel: undefined }],
  ['说没有标题（null）', {}],
])('模型%s：同样是那两句', async (_name, more) => {
  expect(only(await run(more))).toMatchObject(fallback);
});

const broken = async () => { throw new Error('模型挂了'); };
const models = [['没配', undefined], ['坏了', broken], ['说 null', async () => '{"title":null,"result":null}']] as const;

it.each(models)('模型%s：交了文件的显示文件名，不露原话', async (_name, activityModel) => {
  const f = yuanFixture({ activityModel });
  const out = mkdtempSync(join(tmpdir(), 'yuan-act-')); f.config.hands.read.push(out);
  const file = join(out, '清单.txt'); writeFileSync(file, '一行');
  f.fake.plan.push({ text: '', toolCalls: [{ name: 'send_file', arguments: { path: file } }] }, { text: '发你了' }); f.say(ASK); await f.yuan.settled();
  expect(only(f)?.title).toBe('交了 清单.txt');
});

it.each(models)('模型%s：没答成、被停的也不露原话', async (_name, activityModel) => {
  const f = yuanFixture({ activityModel });
  f.fake.plan.push(...Array.from({ length: 4 }, () => ({ status: 400 }))); f.say(ASK); await f.yuan.settled();
  expect(only(f)).toMatchObject({ state: 'failed', title: '没答上来' });

  const g = yuanFixture({ activityModel });
  const gate = createGate(); g.fake.plan.push({ text: '不会说完', gate });
  g.say(ASK); await waitFor(() => g.turns().at(-1)?.status === 'running');
  await g.yuan.stop('web'); gate.release(); await g.yuan.settled();
  expect(only(g)).toMatchObject({ state: 'stopped', title: '还没动手就停了' });
});

it('没做成的那件，结果是失败那句话', async () => {
  const f = yuanFixture();
  f.fake.plan.push(...Array.from({ length: 4 }, () => ({ status: 400 }))); f.say('这句会失败'); await f.yuan.settled();
  expect(only(f)).toMatchObject({ state: 'failed', result: expect.any(String) as string });
});

const SECRET = '整理跨境生意的账目';
const secret = async () => {
  const f = forgetFixture();
  f.fake.plan.push(bash, { text: '外贸账目整理好了' }); await f.say('把我做外贸那几年的账理一下');
  const turn = f.ledger.db.prepare('SELECT turn_id FROM inbound ORDER BY rowid DESC LIMIT 1').pluck().get() as string;
  const forget = async () => { const { proposal } = await f.propose(); f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal); };
  const written = () => f.ledger.db.prepare('SELECT title,result FROM activities WHERE turn_id=?').get(turn) as { title: string | null; result: string | null };
  return { ...f, turn, forget, written, line: `{"title":"${SECRET}","result":"${SECRET}完毕"}` };
};

it('忘掉以后，那件的标题和结果不再留转述（关键词对不上也清）', async () => {
  const f = await secret();
  expect(await writeActivity(f.ledger, f.turn, '外贸账目整理好了', async () => f.line)).toBe(true);
  expect(f.written().title).toBe(SECRET);
  await f.forget();
  expect(f.written()).toEqual({ title: null, result: null });
  expect(JSON.stringify([listActivities(f.ledger, 'main'), activityDetail(f.ledger, f.turn)?.title])).not.toContain(SECRET);
});

it('模型还在写的时候那句话被忘掉：写的不落', async () => {
  const f = await secret();
  expect(await writeActivity(f.ledger, f.turn, '外贸账目整理好了', async () => { await f.forget(); return f.line; })).toBe(false);
  expect(JSON.stringify(f.written())).not.toContain(SECRET);
});
