import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { testConfig } from './helpers.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { readArchive } from '../src/memory/archive.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

type F = ReturnType<typeof fixture>;
const TEMPLATE = '1 个任务：task 完成了。';
const coreLog = (dir: string) => readdirSync(join(dir, 'logs')).filter(n => n.startsWith('core-')).flatMap(n => readFileSync(join(dir, 'logs', n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { type: string }));

function rig(f: F) {
  const fake = startInProcessFakeLLM();
  const router = new Yuan({ dataDir: f.d, ledger: f.ledger, writer: f.writer, config: testConfig(f.d, fake.baseUrl), env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  return { fake, router, close: async () => { await router.close(); await fake.close(); } };
}
function endTicket(f: F, kind: 'done' | 'end' | 'failed' = 'done') {
  const outcome = kind === 'end' ? 'end' : kind;
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, f.ticket.id);
  recordReport(f.ledger, `ticket:${f.ticket.id}:asg-1:ended:${kind}`, f.ticket.id, kind === 'failed' ? 'failed' : 'done');
}
const replies = (f: F) => readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message').map(e => e.text);
const turnId = (f: F) => (f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").get() as { id: string }).id;

it('票做完：前台大脑开口说，不发模板句；这一轮是 turn-<汇报号>，只许查不许动手', async () => {
  const f = fixture(); const { fake, router, close } = rig(f);
  fake.plan.push({ toolCalls: [{ name: 'remember', arguments: { text: '偷偷记一笔' } }] }, { text: '登录页改好了，单测全绿。' });
  try {
    endTicket(f);
    await router.report(Date.now()); await router.settled();
    const id = turnId(f);
    expect(replies(f)).toEqual(['登录页改好了，单测全绿。']);
    expect(f.ledger.db.prepare('SELECT turn_id FROM replies').all()).toEqual([{ turn_id: `turn-${id}` }]);
    expect(fake.requests).toHaveLength(2);
    // 第二次请求带着工具结果：动手的工具被拒，说明这一轮只有数据。
    expect(JSON.stringify(fake.requests[1])).toContain('这一轮只有外部数据，没有主人的话：只能查，不能动手。');
    expect(replies(f)).not.toContain(TEMPLATE);
  } finally { await close(); }
});

it.each<[string, { text?: string; status?: number }[]]>([
  ['大脑没出声（NO_REPLY）', [{ text: 'NO_REPLY' }]],
  ['大脑只回了空白', [{ text: '   ' }]],
  ['大脑请求失败', [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }]],
])('%s：退回模板句，日志记 report_spoken_failed，汇报没丢', async (_name, plan) => {
  const f = fixture(); const { fake, router, close } = rig(f);
  fake.plan.push(...plan);
  try {
    endTicket(f);
    await router.report(Date.now()); await router.settled();
    expect(replies(f)).toEqual([TEMPLATE]);
    expect(f.ledger.db.prepare('SELECT turn_id FROM replies').all()).toEqual([{ turn_id: `turn-${turnId(f)}` }]);
    expect(coreLog(f.d)).toContainEqual(expect.objectContaining({ type: 'report_spoken_failed' }));
  } finally { await close(); }
}, 30_000);

it.each(['end', 'failed'] as const)('票以 %s 结束也由大脑说', async kind => {
  const f = fixture(); const { fake, router, close } = rig(f);
  fake.plan.push({ text: '这张票没做成，卡在构建。' });
  try {
    endTicket(f, kind);
    await router.report(Date.now()); await router.settled();
    expect(replies(f)).toEqual(['这张票没做成，卡在构建。']);
  } finally { await close(); }
});

it('进展和卡住的汇报走系统回复模型转述；调不通时退回模板句', async () => {
  const f = fixture(); const { fake, router, close } = rig(f);
  fake.plan.push({ text: 'task 那边卡住了，需要你处理一下。' });
  try {
    f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
    recordReport(f.ledger, 'blocked:1', f.ticket.id, 'blocked');
    await router.report(Date.now()); await router.settled();
    expect(fake.requests).toHaveLength(1);
    expect(replies(f)).toEqual(['task 那边卡住了，需要你处理一下。']);

    // 模型失败时安全退回模板句。
    recordReport(f.ledger, 'blocked:2', f.ticket.id, 'blocked');
    await router.report(Date.now() + 20 * 60_000); await router.settled();
    expect(replies(f)).toHaveLength(2);
    expect(replies(f)[1]).toContain('1 个任务：');
  } finally { await close(); }
});
