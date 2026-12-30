import { expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../../src/agent/brain/claude.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { FAKE_CLAUDE, marked } from './brain-rig.ts';

// 供应商报错的几种开头（抄自截图和接口文档），后面跟什么都算报错。
const ERRORS = ['Usage Limit Reached', 'You have reached your current quota for this period.', "You've hit your limit", 'Rate limit exceeded',
  'Too many requests', 'API Error: 429', 'API Error: 401', 'API Error: Connection error.'];
const TAILS = ['', ' · resets 3pm', '\nYour limit will reset in 2 days, 18 hours.', ' {"type":"error"}'];
const FRAMES = ['stream', 'assistant', 'result', 'unreplayed'] as const;
// 分块长短跟着序号变：有一次吐一个字的，也有整句一块的。
const split = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

it('供应商的报错不管经哪种帧、怎么分块，都发不到主人面前，改由备用大脑回', async () => {
  const codex = new ScriptedBrain('codex', () => '备用回话');
  const f = yuanFixture({ brains: { codex }, ackJudge: null });
  await f.yuan.close();
  const claude = new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir }, bin: [process.execPath, FAKE_CLAUDE] });
  const y = f.open({ brains: { claude, codex }, streamIdleTimeoutMs: 10_000 });
  y.chain.setPick('claude', { model: 'fake-model', effort: null }); y.chain.setChain(['claude', 'codex']);
  const f2 = { ...f, yuan: y };
  let n = 0;
  for (const [i, error] of ERRORS.entries()) {
    const frame = FRAMES[i % FRAMES.length] as typeof FRAMES[number];
    const chunks = split(error + TAILS[i % TAILS.length], [1, 200, 5, 13, 7][i % 5] as number);
    const from = f.events.length, sent = f.sends().length;
    y.chain.up('claude');
    const plan = frame === 'unreplayed' ? { mode: 'quota-unreplayed', frame: 'result', chunks } : { mode: 'provider', frame, chunks };
    acceptInput(f2, { source: 'chat', via: 'telegram', text: marked(plan) });
    await y.settled();
    expect(f.events.slice(from).flatMap((e) => e.type === 'chat.delta' ? [e.data.text] : []).join(''), `${frame}：${error}`).toBe('备用回话');
    expect(f.sends().slice(sent).map((s) => s.text)).toEqual(['备用回话']);
    expect(f.replies().at(-1)).toMatchObject({ text: '备用回话', brain: 'codex' });
    n++;
  }
  expect(n).toBe(8);
});
