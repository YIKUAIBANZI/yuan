import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { convThread, insertConv } from '../../src/conversations/store.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { forgetWorkerSessions } from '../../src/memory/worker-sessions.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { agentSessionFile } from '../../src/workers/agent-sessions.ts';
import { everyOne, forAll, type Draw } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const TERM = '外贸';
const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-sessions-'));
const ledger = new Ledger(dataDir);
afterAll(() => ledger.close());
const put = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const slug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

const KINDS = ['claude', 'codex', 'agent'] as const;
const OWNERS = ['worker', 'direct', 'side'] as const;
const WHERE = ['main', 'sub'] as const;
const gen = (d: Draw) => ({
  sessions: d.list(() => ({ kind: d.pick(KINDS), owner: d.pick(OWNERS), term: d.pick(['none', ...WHERE] as const), doomed: d.pick([false, false, true]), gone: d.bool() }), 1, 5),
});

test('任意工人和直连会话：含忘记词或属于被撤的任务和对话的，文件删掉、会话号清空，其余原样', async () => {
  const seen = new Set<string>(); let hit = 0; let spared = 0; let n = 0;
  await forAll(gen, ({ sessions }) => {
    ledger.db.exec('DELETE FROM sessions; DELETE FROM assignments; DELETE FROM conversations');
    const home = mkdtempSync(join(tmpdir(), 'yuan-prop-home-'));
    const doomedTickets = new Set<string>(); const doomedConvs = new Set<string>();
    const made = sessions.map((s) => {
      const id = `ses${n++}x`;
      const cwd = join(realpathSync(home), `work.${id}`);
      if (!s.gone) mkdirSync(cwd);
      let held: () => unknown;
      if (s.owner === 'worker') {
        ledger.db.prepare("INSERT INTO sessions(id,worker,external_id,node_id,cwd) VALUES(?,'w',?,'mac',?)").run(`s-${id}`, id, cwd);
        ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,'w','mac','done')").run(`a-${id}`, `t-${id}`, `s-${id}`);
        if (s.doomed) doomedTickets.add(`t-${id}`);
        held = () => ledger.db.prepare('SELECT external_id AS x FROM sessions WHERE id=?').get(`s-${id}`);
      } else {
        const at = new Date().toISOString();
        // 旁聊自己没有文件夹，用它挂着的直连对话的。
        const parent = insertConv(ledger.db, { kind: 'agent', parent: null, agent: 'claude', cwd, at });
        const conv = s.owner === 'side' ? insertConv(ledger.db, { kind: 'side', parent: parent.id, at }) : parent;
        ledger.db.prepare('UPDATE conversations SET session_id=? WHERE id=?').run(id, conv.id);
        if (s.doomed) doomedConvs.add(conv.id);
        held = () => ledger.db.prepare('SELECT session_id AS x FROM conversations WHERE id=?').get(conv.id);
      }
      const text = (where: 'main' | 'sub') => s.term === where ? `聊过${TERM}的事` : '聊跑步';
      let files: string[];
      if (s.kind === 'claude') {
        const project = join(home, '.claude', 'projects', slug(cwd));
        files = [join(project, `${id}.jsonl`), join(project, id, 'subagents', 'a.jsonl')];
        put(files[0] as string, text('main')); put(files[1] as string, text('sub'));
      } else if (s.kind === 'codex') {
        const root = s.owner === 'worker' ? '.yuan-codex' : '.codex';
        files = [join(home, root, 'sessions/2026/12/01', `rollout-2026-12-01T10-00-00-${id}.jsonl`)];
        put(files[0] as string, s.term === 'none' ? '聊跑步' : `聊过${TERM}`);
      } else {
        files = [agentSessionFile(dataDir, id), `${agentSessionFile(dataDir, id)}.tmp`];
        put(files[0] as string, text('main')); put(files[1] as string, text('sub'));
      }
      seen.add(`${s.kind}/${s.owner}/${s.term}`);
      return { s, id, files, held };
    });
    const deleted: string[] = [];
    forgetWorkerSessions(ledger.db, dataDir, [TERM], doomedTickets, doomedConvs, home, (_h, id, dir) => {
      deleted.push(id);
      unlinkSync(join(dir, 'sessions/2026/12/01', `rollout-2026-12-01T10-00-00-${id}.jsonl`));
    });
    for (const m of made) {
      const gone = m.s.doomed || m.s.term !== 'none';
      if (gone) hit++; else spared++;
      expect(m.files.map((f) => existsSync(f)), `${m.s.kind}/${m.s.owner}`).toEqual(m.files.map(() => !gone));
      expect(m.held()).toEqual({ x: gone ? null : m.id });
    }
    expect(deleted.sort()).toEqual(made.filter((m) => m.s.kind === 'codex' && (m.s.doomed || m.s.term !== 'none')).map((m) => m.id).sort());
    rmSync(home, { recursive: true, force: true });
  }, { runs: 60, seed: 3 });
  expect(seen.size).toBeGreaterThan(20);
  expect(hit).toBeGreaterThan(60);
  expect(spared).toBeGreaterThan(20);
});

test('走整条忘记流程：直连和旁聊里说过要忘的话，它们的会话文件和会话号都清掉', () => {
  const n = everyOne([['direct', 'said'], ['side', 'file']] as const, ([owner, how]) => {
    const f = forgetRig();
    const home = mkdtempSync(join(tmpdir(), 'yuan-prop-home-'));
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-cwd-')));
    const at = new Date().toISOString();
    const parent = insertConv(f.ledger.db, { kind: 'agent', parent: null, agent: 'claude', cwd, at });
    const conv = owner === 'side' ? insertConv(f.ledger.db, { kind: 'side', parent: parent.id, at }) : parent;
    f.ledger.db.prepare("UPDATE conversations SET session_id='cl' WHERE id=?").run(conv.id);
    const file = join(home, '.claude', 'projects', slug(cwd), 'cl.jsonl');
    put(file, how === 'file' ? `聊过${TERM}` : '没有那个词');
    if (how === 'said') { const u = f.writer.user(`${TERM}的事你怎么看`, convThread(conv.id), 'web', conv.id); f.ledger.recordUser(u); f.ledger.db.prepare('UPDATE inbound SET processed=1').run(); }
    f.forget([TERM], new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, home }));
    expect(existsSync(file)).toBe(false);
    expect(f.ledger.db.prepare('SELECT session_id FROM conversations WHERE id=?').get(conv.id)).toEqual({ session_id: null });
  });
  expect(n).toBe(2);
});
