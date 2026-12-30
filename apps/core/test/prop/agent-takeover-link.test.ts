import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { dispatchPrep } from '../../src/agent/tools/tasks.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { git } from '../../src/workers/worktree.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { testWorkers } from '../helpers.ts';
import { forAll } from './kit.ts';

it('同一个仓库经任意层软链写成两种路径：接手照样认作同一个仓库，别的仓库照样拒', async () => {
  const f = yuanFixture();
  const root = mkdtempSync(join(tmpdir(), 'yuan-link-'));
  const ident = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
  const repos = ['one', 'two'].map((name) => {
    const dir = join(root, 'deep', name); mkdirSync(dir, { recursive: true });
    git(dir, ['init']); git(dir, [...ident, 'commit', '--allow-empty', '-m', 'init']);
    return dir;
  });
  let links = 0;
  const link = (target: string) => { const at = join(root, `l${links++}`); symlinkSync(target, at); return at; };
  // 每条路：直接写，或链到仓库、链到上层目录、链套链。
  const ways = repos.map((dir, i) => {
    const toRepo = link(dir); const toParent = join(link(join(root, 'deep')), i ? 'two' : 'one');
    return [dir, toRepo, toParent, link(toRepo), link(toParent), join(link(link(join(root, 'deep'))), i ? 'two' : 'one')];
  });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  const prepare = dispatchPrep({ ledger: f.ledger, workers, status: { env: {}, apiModels: () => [] }, dataDir: f.dataDir, deviceId: 'mac', via: () => 'web', catalogs: null });
  const tickets = new Tickets(f.ledger);
  let n = 0; const seen = { linkedOld: 0, linkedNew: 0, other: 0 };
  await forAll((d) => ({ then: d.int(0, 5), now: d.int(0, 5), other: d.pick([false, false, true]) }), ({ then, now, other }) => {
    const old = tickets.dispatch(`seed:${++n}`, { title: `旧${n}`, goal: '做', repo: ways[0]?.[then] as string, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    tickets.setState(old.id, 'running', null); tickets.setState(old.id, 'ended', 'failed');
    const r = prepare({ title: '接着做', goal: '做', repo: ways[other ? 1 : 0]?.[now] as string, worker: 'fake' }, { inputs: [], continueFrom: old.id, srcEventIds: [], threadId: 'thr-main', dryRun: true });
    if (other) { expect(r).toMatchObject({ ok: false, code: 'continue_other_repo' }); seen.other++; return; }
    expect(r).toMatchObject({ ok: true });
    if (then) seen.linkedOld++;
    if (now) seen.linkedNew++;
  }, { runs: 80 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
});
