import type { Ledger } from '../ledger/db.ts';

export type Artifact = `bot:${string}:${'notes'|'checks'|'role'}` | `prompt:${string}` | `skill:${string}` | `taste:${string}` | `route:${string}` | 'budget:params' | 'gate:params' | `code:${string}`;
export type VersionState = 'proposed' | 'canary' | 'live' | 'retired';
export type Author = 'owner' | 'yuan' | 'rsi' | 'dream' | 'release';
export type Version = { version: number; body: string | null; ref: string | null; author: Author; reason: string; eval_ref: string | null; state: VersionState; created_at: string };

const COLUMNS = 'version, body, ref, author, reason, eval_ref, state, created_at';

function insert(ledger: Ledger, artifact: Artifact, v: { body: string | null; ref?: string; author: Author; reason: string; evalRef?: string; state: VersionState }): number {
  const next = (ledger.db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS n FROM versions WHERE artifact = ?').get(artifact) as { n: number }).n;
  ledger.db.prepare('INSERT INTO versions (artifact, version, body, ref, author, reason, eval_ref, state, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(artifact, next, v.body, v.ref ?? null, v.author, v.reason, v.evalRef ?? null, v.state, new Date().toISOString());
  return next;
}

export function propose(ledger: Ledger, p: { artifact: Artifact; body: string | null; author: Author; reason: string; evalRef?: string; ref?: string }): number {
  return insert(ledger, p.artifact, { ...p, state: 'proposed' });
}

export function activate(ledger: Ledger, artifact: Artifact, version: number, state: 'canary' | 'live'): void {
  ledger.db.transaction(() => {
    const row = ledger.db.prepare('SELECT state FROM versions WHERE artifact = ? AND version = ?').get(artifact, version) as { state: VersionState } | undefined;
    if (!row) throw new Error(`${artifact} 没有 v${version}`);
    if (state === 'canary') {
      const other = ledger.db.prepare("SELECT version FROM versions WHERE artifact = ? AND state = 'canary' AND version != ?").get(artifact, version);
      if (other) throw new Error(`${artifact} 已有 canary`);
    } else {
      ledger.db.prepare("UPDATE versions SET state = 'retired' WHERE artifact = ? AND state = 'live' AND version != ?").run(artifact, version);
    }
    ledger.db.prepare('UPDATE versions SET state = ? WHERE artifact = ? AND version = ?').run(state, artifact, version);
  })();
}

export function rollback(ledger: Ledger, artifact: Artifact, toVersion: number): number {
  return ledger.db.transaction(() => {
    const src = ledger.db.prepare('SELECT body, ref FROM versions WHERE artifact = ? AND version = ?').get(artifact, toVersion) as { body: string | null; ref: string | null } | undefined;
    if (!src) throw new Error(`${artifact} 没有 v${toVersion}`);
    ledger.db.prepare("UPDATE versions SET state = 'retired' WHERE artifact = ? AND state = 'live'").run(artifact);
    return insert(ledger, artifact, { body: src.body, ref: src.ref ?? undefined, author: 'owner', reason: `撤 v${toVersion}`, state: 'live' });
  })();
}

export function retire(ledger: Ledger, artifact: Artifact, version: number): void {
  ledger.db.prepare("UPDATE versions SET state = 'retired' WHERE artifact = ? AND version = ?").run(artifact, version);
}

export function live(ledger: Ledger, artifact: Artifact): { version: number; body: string | null } | null {
  return (ledger.db.prepare("SELECT version, body FROM versions WHERE artifact = ? AND state = 'live'").get(artifact) as { version: number; body: string | null } | undefined) ?? null;
}

export function history(ledger: Ledger, artifact: Artifact): Version[] {
  return ledger.db.prepare(`SELECT ${COLUMNS} FROM versions WHERE artifact = ? ORDER BY version DESC`).all(artifact) as Version[];
}

export type SyncResult = 'first' | 'same' | 'replaced' | { proposed: number };

/** 启动时对每段内置提示词调一次：代码里的文本变了，没人改过 live 就直接换上，改过了就只记一条 proposed。 */
export function syncRelease(ledger: Ledger, artifact: Artifact, text: string): SyncResult {
  return ledger.db.transaction((): SyncResult => {
    const latest = ledger.db.prepare("SELECT body FROM versions WHERE artifact = ? AND author = 'release' ORDER BY version DESC LIMIT 1").get(artifact) as { body: string | null } | undefined;
    if (!latest) { insert(ledger, artifact, { body: text, author: 'release', reason: '首版', state: 'live' }); return 'first'; }
    if (latest.body === text) return 'same';
    const current = ledger.db.prepare("SELECT author FROM versions WHERE artifact = ? AND state = 'live'").get(artifact) as { author: Author } | undefined;
    // proposed 也记 release 作者：下次启动文本没变就不会重复提案。
    if (current?.author === 'release') {
      ledger.db.prepare("UPDATE versions SET state = 'retired' WHERE artifact = ? AND state = 'live'").run(artifact);
      insert(ledger, artifact, { body: text, author: 'release', reason: '发新版', state: 'live' });
      return 'replaced';
    }
    return { proposed: insert(ledger, artifact, { body: text, author: 'release', reason: '发新版改了这段，live 已被改过', state: 'proposed' }) };
  })();
}
