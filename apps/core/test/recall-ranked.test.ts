// 主人记得含糊、说法对不齐时，元翻旧事还能翻到。
import { appendFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present } from './helpers.ts';

type Fixture = ReturnType<typeof memoryFixture>;
type Out = {
  matches: { event_id: string; text: string; ticket_id?: string; before?: string; after?: string }[];
  tasks: { ticket_id: string; title: string; project: string }[];
};
function recaller(f: Fixture) {
  const tool = present(memoryTools({ dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, turnId: 'turn-recall', batch: [] }).find((t) => t.name === 'recall'));
  return async (args: object) => (await tool.execute('test', args)).details as Out;
}
const ids = (out: Out) => out.matches.map((m) => m.event_id);

it('一次给几种说法：对上几个少见词的旧话排在只沾一个常用词的新闲聊前面', async () => {
  const f = memoryFixture();
  const wanted = f.writer.user('以后口播视频里演流程，用像素小人剧场，别堆卡片');
  for (let i = 0; i < 35; i++) f.writer.user(`今天又刷到一个视频，第${i}个`);
  const out = await recaller(f)({ query: '视频 口播 像素小人 剧场 动画', limit: 5 });
  expect(out.matches[0]?.event_id).toBe(wanted.event_id);
  expect(out.matches).toHaveLength(5);
});

it('连写的词能搜到原话里拆开说的', async () => {
  const f = memoryFixture();
  const wanted = f.writer.user('浏览器那边的系统提示，里面的提示词要改短');
  f.writer.user('晚上吃什么');
  expect(ids(await recaller(f)({ query: '浏览器提示词' }))).toEqual([wanted.event_id]);
});

it('英文双引号里的整句按原样匹配，拆开出现的不算', async () => {
  const f = memoryFixture();
  const code = f.writer.user('又挂了，报错是 exit code 137，跑到一半就没了');
  f.writer.user('code review 过了，137 行那个 exit 删掉');
  const short = f.writer.user('把提示词要改短这事记一下');
  f.writer.user('提示词以后要改得更短');
  const recall = recaller(f);
  expect(ids(await recall({ query: '"exit code 137"' }))).toEqual([code.event_id]);
  expect(ids(await recall({ query: '"提示词要改短"' }))).toEqual([short.event_id]);
});

it('since、until 按主人时区的日子算，until 含当天；日期写错说参数不对', async () => {
  const f = memoryFixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  const say = (at: string) => { vi.setSystemTime(new Date(at)); return f.writer.user('露营装备清单').event_id; };
  const late = say('2026-03-10T23:30:00+08:00');
  // UTC 还是 10 号，主人那边已经 11 号了。
  const next = say('2026-03-11T00:30:00+08:00');
  vi.useRealTimers();
  const recall = recaller(f);
  expect(ids(await recall({ query: '露营', until: '2026-03-10' }))).toEqual([late]);
  expect(ids(await recall({ query: '露营', since: '2026-03-11' }))).toEqual([next]);
  expect(ids(await recall({ query: '露营', since: '2026-03-10', until: '2026-03-11' }))).toEqual([next, late]);
  for (const bad of [{ since: '3月10日' }, { until: '2026-3-1' }, { since: '2026-02-30' }]) {
    expect(await recall({ query: '露营', ...bad })).toMatchObject({ ok: false, code: 'invalid_args' });
  }
});

it('结果带前后各一句，单看不懂的话也知道在说什么', async () => {
  const f = memoryFixture();
  const asked = f.writer.user('封面配色给两个方案');
  f.writer.assistant('一是蓝白，二是黑黄', 'turn-1', [asked.event_id]);
  const picked = f.writer.user('就第二个吧');
  f.writer.user('顺手把字放大');
  const out = await recaller(f)({ query: '第二个' });
  expect(out.matches[0]).toMatchObject({ event_id: picked.event_id, before: '元：一是蓝白，二是黑黄', after: '主人：顺手把字放大' });
});

it('工人汇报带 ticket_id，同一张票汇报几次只出一条', async () => {
  const f = memoryFixture();
  f.writer.taskEvent('部署脚本写到一半', 'worker:a:1', 'tkt-a');
  f.writer.taskEvent('部署脚本写完了', 'worker:a:2', 'tkt-a');
  f.writer.taskEvent('另一个项目的部署脚本', 'worker:b:1', 'tkt-b');
  const out = await recaller(f)({ query: '部署脚本' });
  expect(out.matches.map((m) => m.ticket_id).sort()).toEqual(['tkt-a', 'tkt-b']);
});

it('派过的活按标题、项目名都搜得到', async () => {
  const f = memoryFixture();
  const tickets = new Tickets(f.ledger);
  const dispatch = (op: string, title: string, repo: string) => tickets.dispatch(op, { title, goal: '按说的做', repo, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' }).id;
  const avatar = dispatch('op-1', '头像换眼睛', '/code/yuan-board');
  const resume = dispatch('op-2', '改简历', '/code/job-hunt');
  const recall = recaller(f);
  expect((await recall({ query: '换眼睛' })).tasks).toEqual([expect.objectContaining({ ticket_id: avatar, title: '头像换眼睛', project: 'yuan-board' })]);
  expect((await recall({ query: 'job-hunt' })).tasks).toEqual([expect.objectContaining({ ticket_id: resume, project: 'job-hunt' })]);
});

it('密钥落在哪个截断口上都不露出来', async () => {
  const f = memoryFixture();
  const secret = 'sk-fake_TEST_abcdefghij0123456789';
  // 写流水时会先抹掉密钥，这里直接补原文行：测的是读出来那一道。
  const base = f.writer.user('开头');
  const archive = join(f.dataDir, 'archive');
  const file = join(archive, present(readdirSync(archive, { recursive: true, encoding: 'utf8' }).find((n) => n.endsWith('.jsonl'))));
  let seq = base.device_seq;
  const raw = (text: string) => {
    seq += 1;
    appendFileSync(file, `${JSON.stringify({ ...base, event_id: `evt-raw-${seq}`, device_seq: seq, text, occurred_at: new Date(Date.parse(base.occurred_at) + seq * 1000).toISOString() })}\n`);
  };
  const queries: string[] = [];
  const add = (key: string, ...texts: string[]) => { queries.push(key); for (const text of texts) raw(text); };
  // 片段尾巴的截断口。
  for (let pad = 255; pad <= 300; pad++) add(`tail${pad}x`, `tail${pad}x ${'字'.repeat(pad)} ${secret}`);
  // 片段开头的截断口（命中词往前留一截）。
  for (let pad = 0; pad <= 75; pad++) add(`head${pad}x`, `${'前'.repeat(100)} ${secret} ${'字'.repeat(pad)} head${pad}x`);
  // 前后句的截断口。
  for (let pad = 40; pad <= 82; pad++) add(`near${pad}x`, `${'字'.repeat(pad)} ${secret}`, `near${pad}x`, `${'字'.repeat(pad)} ${secret}`);
  const recall = recaller(f);
  const leaked: string[] = [];
  for (const query of queries) {
    const out = await recall({ query });
    expect(out.matches[0]?.text).toContain(query);
    const shown = JSON.stringify(out);
    for (let i = 0; i + 10 <= secret.length; i++) if (shown.includes(secret.slice(i, i + 10))) { leaked.push(query); break; }
  }
  expect(leaked).toEqual([]);
});
