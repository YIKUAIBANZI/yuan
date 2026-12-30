import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { proposeTaste } from '../../src/taste/store.ts';
import { breakLedger, forgetRig } from './memory-forget-rig.ts';

vi.setConfig({ testTimeout: 30000 });
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

// 一句带关键词的话，加几样只靠来源挂着它、自己不带关键词的东西。
function seed() {
  const f = forgetRig();
  const said = f.heard('我做过外贸');
  proposeTaste(f.ledger, { domain: 'work', rule: '回话先给结论', evidence: [{ episodeId: 'e1', signalId: 1, quote: '短一点', at: new Date().toISOString(), eventId: said.event_id }] });
  f.ledger.db.prepare("INSERT INTO inbound_files(id,inbound_id,path,name,size,created_at) VALUES('fil',?,'/nonexistent/a.txt','a.txt',1,?)").run(said.event_id, said.recorded_at);
  const left = () => ({
    taste: (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM taste_rules').get() as { n: number }).n,
    files: (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM inbound_files').get() as { n: number }).n,
  });
  return { ...f, left };
}

test('一次做成的忘掉会带走只按来源挂着的派生物', () => {
  const f = seed();
  expect(f.left()).toEqual({ taste: 1, files: 1 });
  f.forget(['外贸']);
  expect(f.left()).toEqual({ taste: 0, files: 0 });
});

test.fails('忘掉失败后用同样的词重做，结果和一次做成的一样', () => {
  const survivors: Record<string, unknown> = {};
  for (const step of ['history', 'sessions', 'ledger'] as const) {
    const f = seed();
    let mend: () => void;
    if (step === 'history') {
      const bin = mkdtempSync(join(tmpdir(), 'prop-git-'));
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *--version*) ;; *filter-repo*) exit 1;; esac\nexec ${realGit} "$@"\n`);
      chmodSync(join(bin, 'git'), 0o755);
      const path = process.env.PATH; process.env.PATH = `${bin}:${path}`; mend = () => { process.env.PATH = path; };
    } else if (step === 'sessions') {
      f.ledger.db.prepare("INSERT INTO brain_sessions(brain,channel,session_id,updated_at) VALUES('claude','web','s',?)").run(new Date().toISOString());
      mend = breakLedger(f.ledger.db, 'DELETE ON brain_sessions');
    } else mend = breakLedger(f.ledger.db, 'DELETE ON taste_rules');
    try { expect(() => f.forget(['外贸'])).toThrow('forget_failed'); } finally { mend(); }
    f.forget(['外贸']);
    survivors[step] = f.left();
  }
  expect(survivors).toEqual({ history: { taste: 0, files: 0 }, sessions: { taste: 0, files: 0 }, ledger: { taste: 0, files: 0 } });
});
