// 专岗派外部 AI：主人在它的对话里开口时能派，汇总回到它的对话；做交来的活、到点的定时不能派。
import { expect, it } from 'vitest';
import { bridgePath } from '../src/agent-bridge/desk.ts';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import type { BrainTurnInput } from '../src/agent/brain/types.ts';
import { acceptInput } from '../src/agent/input.ts';
import { yuanFixture } from './agent-helpers.ts';
import { assign, boot, botReqs, call, job, make, replied, route, text, toolsOf, until, type Rig } from './bots-assign-rig.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { waitFor } from './helpers.ts';

const EXTERNAL = ['delegate_external_ai', 'track_external_ai'];

/** 对方回信了。同步走完「发出、回信、撤回」，core 的邮件定时器插不进来，不会真去连中继。 */
function answer(r: Rig, provider: 'dots' | 'muse', say?: string): void {
  const store = openMailbox(bridgePath(r.dir));
  try {
    const item = store.delivery.active(provider);
    if (!item) throw new Error(`${provider} 没有在投递的`);
    store.delivery.phase(item.message_id, 'queued', 'sent');
    store.delivery.finish(provider, item.token, say ?? item.text);
    store.delivery.revoked(item.message_id);
  } finally { store.close(); }
}
/** 两家都连好、允许自己派。 */
function pair(r: Rig): void {
  const store = openMailbox(bridgePath(r.dir));
  try { for (const p of ['dots', 'muse'] as const) store.delivery.start({ provider: p, address: p === 'dots' ? 'bot@dotmail.com' : 'bot@muse.ai', automatic: true }); } finally { store.close(); }
  for (const p of ['dots', 'muse'] as const) answer(r, p);
}
const jobs = (r: Rig, scope: string) => {
  const store = openMailbox(bridgePath(r.dir));
  try { return store.history(undefined, scope).map((m) => ({ provider: m.provider, text: m.text, state: m.state })); } finally { store.close(); }
};

it('主人在专岗的对话里说一句，它派给小 d 和 Muse；两家回信后汇总落在它的对话，主线没有，它下一轮看得到', async () => {
  const r = await boot({ consolidate: true });
  // 汇总那次模型调用不是谁的对话，单独接住。
  const orig = r.fake.plan.shift.bind(r.fake.plan);
  const ok = { verdict: 'accepted', summary: '说清了' };
  r.fake.plan.shift = () => r.fake.requests.at(-1)?.body.includes('按原任务和验收标准逐家判断')
    ? { text: JSON.stringify({ muse: ok, dots: ok, brief: '汇总：两家都说二月初干冷' }) } : orig();
  const R = route(r);
  const bot = await make(r, '旅游规划');
  pair(r);
  const ask = (provider: string) => call('delegate_external_ai', { provider, text: `请${provider}说说首尔二月初的体感`, criteria: '说清冷不冷', reason: '补一份视角' });
  R.bot('旅游规划').push(ask('dots'), ask('muse'), { text: '两家都派了' });
  await r.say('让小 d 和 Muse 各查一份', bot.conv);
  await replied(r, '两家都派了', bot.conv);
  expect(jobs(r, bot.conv).map((j) => j.provider).sort()).toEqual(['dots', 'muse']);
  expect(jobs(r, 'main')).toEqual([]);

  answer(r, 'dots', '零下五度到五度'); answer(r, 'muse', '干冷，风大');
  await waitFor(async () => (await r.replies(bot.conv)).some((m) => m.text.includes('汇总：两家都说二月初干冷')), 30000);
  expect(await r.replies()).toEqual([]);

  R.bot('旅游规划').push({ text: '接着排' });
  await r.say('那就按这个排', bot.conv);
  await replied(r, '接着排', bot.conv);
  expect(text(botReqs(r, '旅游规划').at(-1)?.body ?? '')).toContain('汇总：两家都说二月初干冷');
}, 60000);

it('专岗做元交来的活时，手上没有外部 AI', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  const tools = toolsOf(botReqs(r)[0]?.body ?? '');
  expect(tools).toContain('dispatch_task');
  for (const name of EXTERNAL) expect(tools).not.toContain(name);
});

it('专岗的对话里主人说话和定时交替：工具清单不变，外部 AI 只在主人发话时能用', async () => {
  const codex = new ScriptedBrain('codex', () => '好');
  const f = yuanFixture({ brains: { codex } });
  f.yuan.chain.setChain(['codex', 'deepseek']);
  const { db } = f.ledger;
  const at = new Date().toISOString();
  db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES('bot-1','旅游规划','排行程','live',?)").run(at);
  db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,bot_id) VALUES('cnv-bot','bot','旅游规划',1,?,'bot-1')").run(at);
  const deps = { writer: f.writer, ledger: f.ledger, yuan: f.yuan };
  acceptInput(deps, { source: 'chat', via: 'web', text: '在吗', conv: 'cnv-bot' }); await f.yuan.settled();
  acceptInput(deps, { source: 'schedule', scheduleName: '晨报', text: '到点了', conv: 'cnv-bot' }); await f.yuan.settled();
  acceptInput(deps, { source: 'chat', via: 'web', text: '继续', conv: 'cnv-bot' }); await f.yuan.settled();

  const names = (i: BrainTurnInput | undefined) => i?.tools.map((t) => t.name).sort();
  expect(f.turns().map((t) => t.source)).toEqual(['chat', 'schedule', 'chat']);
  expect(names(codex.inputs[0])).toEqual(expect.arrayContaining(EXTERNAL));
  for (const i of codex.inputs) expect(names(i)).toEqual(names(codex.inputs[0]));
  expect(codex.inputs.map((i) => EXTERNAL.map((n) => i.blockTool(n) !== undefined))).toEqual([[false, false], [true, true], [false, false]]);
});
