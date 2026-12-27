// 工人开工用哪个模型和档位：派工点名 > 模型页默认；模型页的档位只跟模型页的模型走。
import { describe, expect, it } from 'vitest';
import type { Ledger } from '../src/ledger/db.ts';
import type { WorkersRegistry } from '../src/workers/registry.ts';
import { workerPick } from '../src/workers/status.ts';
import { yuanFixture } from './agent-helpers.ts';

type W = WorkersRegistry['workers'][string];
const claude = (): W => ({ adapter: 'claude-agent-acp', executable: 'claude', model: null });
const codex = (): W => ({ adapter: 'codex-acp', executable: 'bundled', model: null });
const hermes = (): W => ({ adapter: 'acp', agent: 'hermes', executable: 'hermes', model: null });
const page = (ledger: Ledger, brain: string, model: string, effort: string | null) =>
  ledger.db.prepare('INSERT INTO brain_picks(brain, model, effort, updated_at) VALUES (?,?,?,?)').run(brain, model, effort, '2026-12-03');
const ledger = () => yuanFixture({ ackJudge: null }).ledger;

// 三种工人各走一遍同一张表。
describe.each([['claude', claude], ['codex', codex], ['hermes', hermes]] as const)('%s 工人', (brain, make) => {
  it('什么都没挑：不点名模型和档位', () => {
    expect(workerPick(ledger(), make())).toEqual({ model: null, effort: null });
  });

  it('只有模型页默认：用它的模型和档位', () => {
    const l = ledger(); page(l, brain, 'm-page', 'high');
    expect(workerPick(l, make())).toEqual({ model: 'm-page', effort: 'high' });
  });

  it('派工点名的模型压过模型页；点了别的模型就不带模型页的档位', () => {
    const l = ledger(); page(l, brain, 'm-page', 'high');
    expect(workerPick(l, make(), { model: 'm-named' })).toEqual({ model: 'm-named', effort: null });
  });

  it('派工点名的恰好是模型页那个模型：也不带模型页的档位（档位只在没点名模型时带）', () => {
    const l = ledger(); page(l, brain, 'm-page', 'high');
    expect(workerPick(l, make(), { model: 'm-page' })).toEqual({ model: 'm-page', effort: null });
  });

  it('派工点名的档位压过模型页的', () => {
    const l = ledger(); page(l, brain, 'm-page', 'high');
    expect(workerPick(l, make(), { effort: 'low' })).toEqual({ model: 'm-page', effort: 'low' });
    expect(workerPick(l, make(), { model: 'm-named', effort: 'low' })).toEqual({ model: 'm-named', effort: 'low' });
  });

  it.each(['default', ''])('模型页默认是 %j：等于没挑', (picked) => {
    const l = ledger(); page(l, brain, picked, 'high');
    expect(workerPick(l, make())).toEqual({ model: null, effort: null });
  });

  it('别家的模型页默认不串过来', () => {
    const l = ledger(); page(l, 'someone-else', 'm-page', 'high');
    expect(workerPick(l, make())).toEqual({ model: null, effort: null });
  });
});

it('子 agent 没有模型页那一家：不吃任何模型页默认', () => {
  const l = ledger(); page(l, 'yuan-agent', 'm-page', 'high');
  expect(workerPick(l, { adapter: 'yuan-agent', executable: 'bundled', model: null })).toEqual({ model: null, effort: null });
});
