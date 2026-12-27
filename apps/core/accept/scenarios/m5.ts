// M5 验收：技能清单进提示词、skill 读到正文；MCP 工具调通、结果包数据块。走真 core。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { ok, startYuan, step, until, type AcceptCtx, type Scenario } from '../harness.ts';

const fakeMcp = fileURLToPath(new URL('../../test/fakes/fake-mcp-server.ts', import.meta.url));
const call = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ name, arguments: args }] });
type Step = { tool: string; verb: string; title: string; status: string };

async function open(ctx: AcceptCtx, prepare: (dir: string) => void) {
  const y = await startYuan(ctx, { prepare });
  const requests = () => y.fake.requests.filter((r) => r.method === 'POST').map((r) => r.body);
  const steps = () => {
    const db = new Database(join(y.dir, 'ledger.db'), { readonly: true });
    const rows = db.prepare('SELECT tool,verb,title,status FROM agent_steps ORDER BY rowid').all() as Step[];
    db.close(); return rows;
  };
  const finished = () => until('这一轮结束', () => (requests().length >= 2 && steps()[0]?.status === 'done' ? true : undefined));
  return { ...y, requests, steps, finished };
}

const X1: Scenario = { id: 'X1', async run(ctx) {
  const body = '1. 先翻本周的任务\n2. 按「做了什么、卡在哪、下周」写三段';
  const y = await open(ctx, (dir) => {
    mkdirSync(join(dir, 'skills/周报'), { recursive: true });
    writeFileSync(join(dir, 'skills/周报/SKILL.md'), `---\nname: 周报\ndescription: 帮 Banz 写每周工作周报\n---\n${body}\n`);
  });
  y.fake.plan.push(call('skill', { name: '周报' }), { text: '照做了' });
  await y.say('帮我写周报');
  await y.finished();
  await step('第一次请求的提示词里有周报那一行', () => { ok(y.requests()[0]?.includes('- 周报：帮 Banz 写每周工作周报'), '提示词里没有技能清单'); });
  await step('第二次请求带回 SKILL.md 正文', () => {
    const second = y.requests()[1] ?? '';
    ok(second.includes('先翻本周的任务') && second.includes(`技能文件夹：${join(y.dir, 'skills/周报')}`), '第二次请求里没有技能正文');
  });
  await step('步骤是「用技能 周报」', () => {
    const s = y.steps()[0];
    ok(s?.tool === 'skill' && s.verb === '用技能' && s.title === '周报' && s.status === 'done', `步骤是 ${JSON.stringify(y.steps())}`);
  });
} };

const X2: Scenario = { id: 'X2', async run(ctx) {
  const y = await open(ctx, (dir) => {
    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(join(dir, 'config/mcp.yaml'), dump({ servers: { fake: { command: process.execPath, args: [fakeMcp] } } }));
  });
  y.fake.plan.push(call('mcp__fake__echo', { text: '你好' }), { text: '回声收到' });
  await y.say('让 fake 回声一下');
  await y.finished();
  await step('echo 结果包在数据块里回到模型', () => {
    ok(y.requests()[1]?.includes('<yuan_data kind=\\"mcp:fake\\">') && y.requests()[1]?.includes('echo: 你好'), '第二次请求里没有包好的 echo 结果');
  });
  await step('步骤记成 mcp:fake', () => {
    const s = y.steps()[0];
    ok(s?.tool === 'mcp:fake' && s.verb === '调' && s.title === 'fake.echo' && s.status === 'done', `步骤是 ${JSON.stringify(y.steps())}`);
  });
} };

export default [X1, X2] satisfies Scenario[];
