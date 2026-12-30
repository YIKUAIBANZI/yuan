import { DEFAULT_PERMISSION_POLICY, VIAS } from '@yuan/shared';
import { expect, it, vi } from 'vitest';
import type { Approver } from '../../src/agent/brain/types.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { permissionHandler } from '../../src/workers/run/permissions.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';
import { scratch } from './workers3-shim-rig.ts';

it('工人要问人时，审批发往最近一句聊天的那个渠道，没说过话发网页', async () => {
  const d = scratch(); const ledger = new Ledger(d);
  const asked: string[] = [];
  const approve = vi.fn<Approver>(async (ask) => { asked.push(ask.channel); return { allow: true, reason: '批了' }; });
  const run = { tickets: { assignment: () => ({ status: 'running' }) }, options: { ledger, approve, env: { HOME: d }, dataDir: d, workers: { bash_allow: [] }, policy: () => ({ ...DEFAULT_PERMISSION_POLICY, allow_tmp_delete: false }) } };
  const ask = permissionHandler(run as never, { id: 'a', ticketId: 't', worker: 'fake', native: undefined, externalTools: false,
    workspace: { floorAllowed: [], tier: 'sandbox', cwd: d, target: { worktree: { cwd: d } }, plain: null } as never });
  const covered = new Set<string>(); let n = 0;
  await forAll((g) => g.list(() => ({ source: g.pick(['chat', 'chat', 'report', 'worker']), via: g.pick(VIAS) }), 0, 5), async (messages) => {
    ledger.db.prepare('DELETE FROM inbound').run(); asked.length = 0;
    for (const m of messages) ledger.db.prepare("INSERT INTO inbound (id,source,body,created_at,via) VALUES (?,?,'x','x',?)").run(`i${n++}`, m.source, m.via);
    const answer = await ask({ toolCall: { toolCallId: 'c', name: 'Bash', title: 'Bash', kind: 'execute', rawInput: { command: 'rm report.txt' } }, options: [] }, true);
    expect(answer.allow).toBe(true);
    const want = messages.filter((m) => m.source === 'chat').at(-1)?.via ?? 'web';
    expect(asked).toEqual([want]);
    covered.add(want);
  }, { runs: 200, seed: 1 });
  ledger.close();
  expect([...covered].sort()).toEqual([...present(VIAS)].sort());
});
