// 同一个会话里各轮的工具清单要一样：Codex 按工具名换线程，别家按它换进程，清单一变就丢上下文。
import { expect, it } from 'vitest';
import type { BrainTurnInput } from '../src/agent/brain/types.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

const names = (input: BrainTurnInput | undefined) => input?.tools.map((t) => t.name).sort();

it('主对话里主人说话和定时交替，工具清单不变；外部 AI 那两件只在主人发话时能用', async () => {
  const codex = new ScriptedBrain('codex', () => '好');
  const f = yuanFixture({ brains: { codex } });
  f.yuan.chain.setChain(['codex', 'deepseek']);
  f.say('在吗'); await f.yuan.settled();
  f.tick('晨报', '到点了'); await f.yuan.settled();
  f.say('继续'); await f.yuan.settled();

  expect(f.turns().map((t) => t.source)).toEqual(['chat', 'schedule', 'chat']);
  expect(names(codex.inputs[0])).toEqual(expect.arrayContaining(['delegate_external_ai', 'track_external_ai']));
  for (const input of codex.inputs) expect(names(input)).toEqual(names(codex.inputs[0]));
  const blocked = codex.inputs.map((i) => ['delegate_external_ai', 'track_external_ai'].map((n) => i.blockTool(n) !== undefined));
  expect(blocked).toEqual([[false, false], [true, true], [false, false]]);
});
