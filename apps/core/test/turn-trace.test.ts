import { expect, it, vi } from 'vitest';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

it('下一轮交给大脑的历史里，上一句回复带着那一轮做过什么；只派活记事的轮不带', async () => {
  const f = yuanFixture({ brains: {} });
  const plan = [['bash', 'remember'], ['remember'], []];
  const brain = new ScriptedBrain('claude', (input) => {
    for (const [i, name] of (plan.shift() ?? []).entries()) {
      const id = `${input.turnId}-${i}`;
      input.onEvent({ type: 'tool_start', id, name, args: { command: 'ls /tmp' } });
      input.onEvent({ type: 'tool_end', id, name, result: { content: [], details: {} }, isError: false });
    }
    return '好';
  });
  const y = f.open({ brains: { claude: brain } });
  y.chain.setPick('claude', { model: 'claude-default', effort: 'low' }); y.chain.setChain(['claude', 'codex', 'deepseek']);
  const { acceptInput } = await import('../src/agent/input.ts');
  for (const text of ['第一问', '第二问', '第三问']) {
    acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, { source: 'chat', via: 'web', text });
    await y.settled();
  }
  const replies = brain.inputs[2]?.history.filter((m) => m.role === 'assistant') ?? [];
  expect(replies).toHaveLength(2);
  expect(replies[0]?.did).toContain('这一轮做过');
  expect(replies[0]?.did).toContain('ls /tmp');
  expect(replies[0]?.did).toContain('<yuan_data kind="turn_steps">');
  expect(replies[1]?.did).toBeUndefined();
});
