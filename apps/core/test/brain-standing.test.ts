import { expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { turnMessage, viewColumns } from '../src/agent/brain/cli.ts';
import type { SessionRow } from '../src/agent/brain/cli.ts';
import type { BrainTurnInput } from '../src/agent/brain/types.ts';
import { insertConv } from '../src/conversations/store.ts';
import { addRecent } from '../src/recents/store.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { yuanFixture } from './agent-helpers.ts';
import { testWorkers } from './helpers.ts';

/** 照 CLI 大脑的存法把几轮接在一个会话里，回每轮真正发出去的字。 */
function sent(inputs: BrainTurnInput[]): string[] {
  let row: SessionRow | undefined;
  return inputs.map((input) => {
    const m = turnMessage(input, row);
    row = { session_id: 's', seen_id: m.seen, seen_turn: input.turnId, injected: 0, pid: null, stable: m.stable, ...viewColumns(m, row, true) };
    return m.text;
  });
}
function setup() {
  const claude = new ScriptedBrain('claude', () => '好');
  const f = yuanFixture({ brains: { claude } });
  f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' }); f.yuan.chain.setChain(['claude', 'deepseek']);
  return { f, claude };
}

it('旁聊连说三句：开聊时的近况只在第一句发，现场每句都有', async () => {
  const { f, claude } = setup();
  const side = insertConv(f.ledger.db, { kind: 'side', parent: 'main', title: '旁聊', seed: '主线在说红烧肉', at: new Date().toISOString() });
  for (const text of ['一', '二', '三']) { acceptInput(f, { source: 'chat', via: 'web', text, conv: side.id }); await f.yuan.settled(); }
  const [a, b, c] = sent(claude.inputs);
  expect(a).toContain('开旁聊时主线在说的：'); expect(a).toContain('主线在说红烧肉');
  for (const t of [b, c]) { expect(t).toContain('kind="scene"'); expect(t).toContain('这是主人另开的旁聊'); expect(t).toContain('旁聊近况'); expect(t).not.toContain('红烧肉'); expect(t).not.toContain('开旁聊时'); }
});

it('主线：清单和近期的事没变就不重发，近期的事添了一件整块重发，清单没了说没有了', async () => {
  const { f, claude } = setup();
  const jot = (text: string) => addRecent(f.ledger, { text, source: 'owner', srcEventIds: [], timezone: 'Asia/Shanghai', now: new Date() });
  f.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','官网清单','thr-main','turn','[]','stopped',1,'2026-12-13','2026-12-13')").run();
  jot('要去看牙');
  const say = async (t: string) => { f.say(t); await f.yuan.settled(); };
  await say('一'); await say('二'); jot('要买猫粮'); await say('三');
  f.ledger.db.prepare("UPDATE plans SET status='done' WHERE id='p'").run(); await say('四');
  const [a, b, c, d] = sent(claude.inputs);
  expect(a).toContain('官网清单'); expect(a).toContain('要去看牙');
  expect(b).not.toContain('官网清单'); expect(b).not.toContain('要去看牙'); expect(b).toContain('没变、照上面最近那块的：清单、近期的事。');
  expect(c).not.toContain('官网清单'); expect(c).toContain('要去看牙'); expect(c).toContain('要买猫粮');
  expect(d).toContain('这会儿没有了：清单。'); expect(d).not.toContain('要买猫粮');
});

it('主线：工人那块没变不重发，工人表变了整块重发', async () => {
  const claude = new ScriptedBrain('claude', () => '好');
  const workers = testWorkers({ first: { adapter: 'claude-agent-acp', executable: process.execPath } });
  const f = yuanFixture({ brains: { claude }, workers });
  f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' }); f.yuan.chain.setChain(['claude', 'deepseek']);
  const say = async (t: string) => { f.say(t); await f.yuan.settled(); };
  // 各家的模型清单是后台取的，先取到手，头两轮的名册才一样。
  await f.yuan.catalogs.load('first');
  await say('一'); await say('二');
  workers.workers['second'] = { adapter: 'claude-agent-acp', executable: process.execPath };
  await say('三');
  const [a, b, c] = sent(claude.inputs);
  expect(a).toContain('- first：');
  expect(b).not.toContain('- first：'); expect(b).toMatch(/没变、照上面最近那块的：.*工人/);
  expect(c).toContain('- first：'); expect(c).toContain('- second：');
});
