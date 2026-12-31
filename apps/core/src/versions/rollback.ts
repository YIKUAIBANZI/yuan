import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordSkillEvent } from '../agent/skills.ts';
import type { Ledger } from '../ledger/db.ts';
import { signal } from '../feedback/index.ts';
import { MemoryConflict } from '../memory/writer.ts';
import { activate, live, rollback, type Artifact } from './index.ts';
import { platform } from '../platform/index.ts';

// 技能的 live 换了一版：用那一版全文覆盖 SKILL.md，再记一条 skill_events（kind 有 CHECK，换版记成 live，原因里写明）。
// 和换版放同一个事务里调：文件写不进去账本就不换；写旁边再改名，盘满也不会留下半份。
function writeLiveSkill(ledger: Ledger, dataDir: string, name: string, reason: string): void {
  recordSkillEvent(ledger, { name, kind: 'live', reasons: [reason] });
  const folder = join(dataDir, 'skills', name);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'SKILL.md');
  writeFileSync(`${file}.tmp`, live(ledger, `skill:${name}`)?.body ?? '');
  platform.files.rename(`${file}.tmp`, file);
}

// 只有技能和提示词能撤；其他对象的撤回要等它们接进来。
export function rollbackArtifact(ledger: Ledger, dataDir: string, artifact: Artifact, version: number): number {
  if (!artifact.startsWith('skill:') && !artifact.startsWith('prompt:')) throw new Error(`${artifact} 不支持撤回`);
  return ledger.db.transaction(() => {
    const created = rollback(ledger, artifact, version);
    if (artifact.startsWith('skill:')) {
      const name = artifact.slice('skill:'.length);
      signal(ledger, { targetKind: 'skill', targetId: name, signal: 'veto', detail: `撤到 v${version}` });
      writeLiveSkill(ledger, dataDir, name, `撤 v${version}`);
    }
    return created;
  })();
}

/** 主人批了改进提议：那一版换上。 */
export function applySkillVersion(ledger: Ledger, dataDir: string, name: string, version: number): void {
  ledger.db.transaction(() => {
    activate(ledger, `skill:${name}`, version, 'live');
    writeLiveSkill(ledger, dataDir, name, `改进 v${version}`);
  })();
}

/** 撤一次改动：换回改之前在用的那版。之后又改过的不撤，不然后来那次也没了。 */
export function undoSkillRevision(ledger: Ledger, dataDir: string, name: string, version: number): void {
  const artifact = `skill:${name}` as const;
  if (live(ledger, artifact)?.version !== version) throw new MemoryConflict();
  const before = ledger.db.prepare(`SELECT MAX(version) AS v FROM versions v WHERE artifact=? AND version<? AND state='retired'
    AND NOT EXISTS (SELECT 1 FROM learned l WHERE l.kind='skill_revise' AND l.artifact=v.artifact AND l.version=v.version AND l.settled_as='reject')`).get(artifact, version) as { v: number };
  rollbackArtifact(ledger, dataDir, artifact, before.v);
}
