// 攒意图例子：pnpm eval:intent-export [--data-dir <dir>]
// 每句主人的话、旁路的五问预测、这件事最后的道，导成 jsonl。只读账本，不和运行中的 core 抢写。
import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { laneOf, type IntentResult, type Lane } from '../../src/agent/intent.ts';
import { resolveDataDir } from '../../src/paths.ts';

export type IntentExample = { inbound_id: string; at: string; text: string; episode_id: string | null; lane: Lane | null; intent: IntentResult | null; wrong: boolean };

export function exportIntent(dataDir: string, now: Date): { file: string; rows: IntentExample[] } {
  const db = new Database(join(dataDir, 'ledger.db'), { readonly: true, fileMustExist: true });
  const raw = db.prepare(`SELECT i.id, i.created_at, i.body, i.episode_id, e.lane, t.intent FROM inbound i
    LEFT JOIN episodes e ON e.id = i.episode_id LEFT JOIN turns t ON t.id = i.turn_id
    WHERE i.source = 'chat' ORDER BY i.rowid`).all() as { id: string; created_at: string; body: string; episode_id: string | null; lane: Lane | null; intent: string | null }[];
  db.close();
  const rows = raw.map((r): IntentExample => {
    const intent = r.intent === null ? null : JSON.parse(r.intent) as IntentResult;
    // 纠正、批复、叫停沿用这件事的道，不算预判了 chat。
    const wrong = intent !== null && r.lane === 'work' && laneOf(intent.kind, r.lane) === 'chat';
    return { inbound_id: r.id, at: r.created_at, text: r.body, episode_id: r.episode_id, lane: r.lane, intent, wrong };
  });
  const dir = join(dataDir, 'eval', 'intent');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `intent-${now.toISOString().replace(/[:.]/g, '-')}.jsonl`);
  writeFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  return { file, rows };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' } } });
  const dataDir = resolveDataDir({ ...(values['data-dir'] && { flag: values['data-dir'] }), env: process.env, home: homedir() });
  const { file, rows } = exportIntent(dataDir, new Date());
  console.log(`${rows.length} 句，${rows.filter((r) => r.wrong).length} 句预判 chat 后来成了 work → ${file}`);
}
