import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Ledger } from '../ledger/db.ts';

// 子 agent 的会话历史，一个会话一个文件。不放本票 TMPDIR：那个目录票一结束就删，而做完的票还能被主人叫回来接着做。
export const agentSessionDir = (dataDir: string) => join(dataDir, 'worker-sessions');
export const agentSessionFile = (dataDir: string, sessionId: string) => join(agentSessionDir(dataDir), `${sessionId}.json`);

export const AGENT_SESSION_KEEP_DAYS = 30;
/** 启动时清：超过 30 天没动、票也结束了的才删；还开着的票不管放多久都留着。 */
export function pruneAgentSessions(ledger: Ledger, dataDir: string, now = Date.now()): number {
  const dir = agentSessionDir(dataDir);
  if (!existsSync(dir)) return 0;
  const open = ledger.db.prepare("SELECT 1 FROM sessions s JOIN assignments a ON a.session_id=s.id JOIN tickets t ON t.id=a.ticket_id WHERE s.external_id=? AND t.status<>'ended'");
  const old = readdirSync(dir).map(name => join(dir, name)).filter(path => now - statSync(path).mtimeMs > AGENT_SESSION_KEEP_DAYS * 86400000
    && !open.get(path.slice(dir.length + 1).replace(/\.json$/, '')));
  for (const path of old) rmSync(path);
  return old.length;
}
