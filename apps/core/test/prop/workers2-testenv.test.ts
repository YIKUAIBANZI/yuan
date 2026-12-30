import { expect, it } from 'vitest';
import type { WorkerRunner } from '../../src/workers/runner.ts';
import { present } from '../helpers.ts';
import { everyOne, product } from './kit.ts';
import { rig } from './workers2-rig.ts';

it('哪种适配器、哪种可执行路径，仓库测试都跑得起来，结果只看测试本身', async () => {
  const r = rig(); let n = 0; let exit = 0;
  const envs: Record<string, string>[] = [];
  (r.runner as unknown as { run: { options: ConstructorParameters<typeof WorkerRunner>[0] } }).run.options.runTest = async ({ env }) => {
    envs.push(env); return { result: exit ? 'fail' : 'pass', exitCode: exit, outputTail: '' };
  };
  r.workers.repo_test_commands = { [r.repo]: 'make check' };
  const worker = present(r.workers.workers.fake);
  const domain = [...product([
    ['claude-agent-acp', process.execPath], ['codex-acp', 'bundled'], ['yuan-agent', 'bundled'], ['acp', 'gemini'], ['acp', 'not-on-path'],
  ] as const, [0, 1])];
  const results: { adapter: string; code: number; found: unknown; bin: string | undefined }[] = [];
  for (const [[adapter, executable], code] of domain) {
    Object.assign(worker, { adapter, executable, ...(adapter === 'acp' && { agent: 'gemini-acp' }) }); exit = code; envs.length = 0;
    const ticket = r.dispatch(`e${n++}`);
    r.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('[\"tests_pass\"]')) WHERE id=?").run(ticket.id);
    await r.run('start_assignment', ticket.id);
    present(r.rounds.at(-1)).end(); await r.settled(ticket.id);
    const body = r.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=?").pluck().get(ticket.id) as string | undefined;
    const found = body ? (JSON.parse(body) as { test_result?: string }).test_result : r.ledger.db.prepare("SELECT json_extract(payload,'$.test_result') FROM worker_events WHERE kind='verify' ORDER BY id DESC LIMIT 1").pluck().get();
    expect(envs.length, `${adapter} ${executable}`).toBeGreaterThan(0);
    results.push({ adapter, code, found, bin: envs[0]?.CLAUDE_CODE_EXECUTABLE });
  }
  expect(everyOne(results, (o) => {
    expect(o.found).toBe(o.code ? 'fail' : 'pass');
    expect(o.bin).toBe(o.adapter === 'claude-agent-acp' ? process.execPath : undefined);
  })).toBe(10);
}, 60_000);
