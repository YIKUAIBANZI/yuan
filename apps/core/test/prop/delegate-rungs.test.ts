import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Delegation } from '@yuan/shared';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { snapshotRefs } from '../../src/workers/refs-snapshot.ts';
import { git } from '../../src/workers/worktree.ts';
import { askJSON, setMemoryPick } from '../../src/memory/llm.ts';
import { startInProcessFakeLLM } from '../fakes/in-process-llm.ts';
import type { FakeStep } from '../fakes/fake-llm.ts';
import { present, testConfig } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { product } from './kit.ts';

const fakes: ReturnType<typeof startInProcessFakeLLM>[] = [];
afterEach(async () => { for (const fake of fakes.splice(0).reverse()) await fake.close(); vi.restoreAllMocks(); });
const reply = JSON.stringify({ decision: 'answer', answer: '先保留旧 API。', basis: '缩小改动范围。' });
type State = 'ok' | 'down' | 'garbled' | 'absent';
const step = (s: State): FakeStep[] => s === 'ok' ? [{ text: reply }] : s === 'down' ? [{ status: 500 }] : s === 'garbled' ? [{ text: '我觉得可以' }] : [];

type Picked = 'absent' | 'ok' | 'down' | 'garbled';
type Primary = 'ok' | 'down' | 'garbled';
type Fallback = Primary | 'absent';
function rig(config: ReturnType<typeof testConfig>, [picked, primary, fallback]: [Picked, Primary, Fallback], fake: ReturnType<typeof startInProcessFakeLLM>) {
  config.models.consolidate = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  config.models.fallback = fallback === 'absent' ? null : { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  setMemoryPick(config, async () => picked === 'absent' ? undefined : { id: 'claude', model: 'm', once: async () => picked === 'down' ? null : { text: picked === 'ok' ? reply : '我觉得可以', usage: zeroUsage() } });
  fake.plan.length = 0; fake.requests.length = 0;
  fake.plan.push(...step(primary), ...step(fallback));
}
const answers = (c: readonly State[]) => c.includes('ok');
const asked = ([picked, primary, fallback]: [Picked, Primary, Fallback]) => picked === 'ok' ? 0 : primary === 'ok' || fallback === 'absent' ? 1 : 2;

it('后台一问按主人挑的、配置的、备用的往下问，有一家答得上就有结果', async () => {
  const fake = startInProcessFakeLLM(); fakes.push(fake);
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-rungs-'));
  const config = testConfig(dir, fake.baseUrl);
  const all = [...product(['absent', 'ok', 'down', 'garbled'] as const, ['ok', 'down', 'garbled'] as const, ['ok', 'down', 'garbled', 'absent'] as const)];
  let ok = 0;
  for (const c of all) {
    rig(config, c, fake);
    const got = await askJSON({ config, env: { YUAN_TEST_KEY: 'fake' }, system: 's', prompt: 'p', parse: (v) => v }).then(() => true, () => false);
    expect(got, c.join('/')).toBe(answers(c));
    expect(fake.requests.length, c.join('/')).toBe(asked(c));
    if (got) ok++;
  }
  expect([all.length, ok]).toEqual([48, 30]);
  rmSync(dir, { recursive: true, force: true });
});

it('代答也走这条路：配置里那家答不上时换别家答，都不行才上报', async () => {
  const cases: [Picked, Primary, Fallback][] = [['ok', 'down', 'absent'], ['down', 'down', 'ok'], ['absent', 'garbled', 'ok'], ['garbled', 'down', 'down']];
  for (const c of cases) {
    const fake = startInProcessFakeLLM(); fakes.push(fake);
    const f = fixture('cancel');
    f.config.providers = testConfig(f.d, fake.baseUrl).providers;
    rig(f.config, c, fake);
    const a = f.latest();
    f.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=?,external_id=? WHERE id=?').run(f.repo, git(f.repo, ['branch', '--show-current']), git(f.repo, ['rev-parse', 'HEAD']), 'fake-session', a.session_id);
    f.tickets.event(a.id, 'refs_snapshot', snapshotRefs(f.repo));
    f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
    f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
    f.runner.report(a.id, 'fake result', '已完成部分已提交\nYUAN_QUESTION: 旧 API 要不要顺手删掉？');
    await f.execute('delegate_question');
    const d = present((f.ledger.db.prepare('SELECT * FROM delegations').all() as Delegation[]).at(-1));
    expect(d.status, c.join('/')).toBe(answers(c) ? 'answered' : 'escalated');
    expect(fake.requests.length, c.join('/')).toBe(asked(c));
  }
  expect(cases.filter(answers)).toHaveLength(3);
});
