import { expect, it } from 'vitest';
import type { McpToolInfo } from '../../src/agent/mcp.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { testWorkers } from '../helpers.ts';
import { forAll } from './kit.ts';

const SERVERS = ['gmail', 'gmail-2', 'gmail-3', 'calendar', 'calendar-2', 'notes'] as const;
type Change = { server: (typeof SERVERS)[number]; how: 'add' | 'remove' };

it('任意账号增删、接着同一段对话聊：每一轮给元的清单都写明此刻哪台是哪个账号', async () => {
  let catalog: McpToolInfo[] = [];
  const brain = new ScriptedBrain('codex', () => '好');
  const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null, externalTools: () => catalog,
    workers: testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }) });
  f.yuan.chain.setChain(['codex']);
  const seen = { labelled: 0, addedMidway: 0, removedMidway: 0, plain: 0 };
  await forAll((d) => d.list((x): Change => ({ server: x.pick(SERVERS), how: x.pick(['add', 'add', 'remove']) }), 1, 5), async (changes) => {
    const on = new Set<string>(); catalog = [];
    for (const [k, { server, how }] of changes.entries()) {
      const had = on.has(server);
      if (how === 'add') on.add(server); else on.delete(server);
      // 账号名跟着位置走，和真的一样：同一台永远是那个账号；notes 没有账号。
      catalog = [...on].map((s) => ({ server: s, name: 'search', description: '', inputSchema: {}, gate: null, ...(s !== 'notes' && { account: `账号 ${s}@x.com` }) }));
      f.say('看看'); await f.yuan.settled();
      const input = brain.inputs.at(-1);
      const given = [input?.prompt.turn, ...(input?.prompt.standing ?? []).map((s) => s.text)].join('\n');
      for (const s of SERVERS) {
        if (!on.has(s)) { expect(given).not.toContain(`- ${s}：`); expect(given).not.toContain(`- ${s}（`); continue; }
        if (s === 'notes') { expect(given).toContain('- notes：'); seen.plain++; } else { expect(given).toContain(`- ${s}（账号 ${s}@x.com）：`); seen.labelled++; }
      }
      expect(given.includes('先问')).toBe([...on].some((s) => s !== 'notes'));
      if (k > 0 && how === 'add' && !had) seen.addedMidway++;
      if (k > 0 && how === 'remove' && had) seen.removedMidway++;
    }
  }, { runs: 18 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
});
