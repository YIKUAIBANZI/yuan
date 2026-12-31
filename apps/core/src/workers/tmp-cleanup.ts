import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Ledger } from '../ledger/db.ts';
import { platform } from '../platform/index.ts';
import { uploadsDir } from './sandbox.ts';

export type TmpCleanupResult = { removed: number; skipped: number; details: { name: string; reason: string }[] };
// 产品的 ticketTmpPath 使用 ULID 末八位的小写形式；不能从别的 yuan-* 名字猜票号。
const ticketSuffix = /^yuan-([0-9a-hjkmnp-tv-z]{8})$/u;
export function cleanupOrphanTmp(ledger: Ledger, root = platform.files.tmpRoot()): TmpCleanupResult {
  const result: TmpCleanupResult = { removed: 0, skipped: 0, details: [] };
  // 看板上直接收下、或 core 中途退出的票，没走到结束时那次清理。
  const uploads = dirname(uploadsDir(ledger.dataDir, '-'));
  const ended = ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND status='ended'");
  for (const id of existsSync(uploads) ? readdirSync(uploads) : []) if (ended.get(id)) rmSync(join(uploads, id), { recursive: true, force: true });
  const skip = (name: string, reason: string) => { result.skipped++; result.details.push({ name, reason }); };
  let names: string[];
  try { names = readdirSync(root); }
  catch (error) { skip(root, error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'root_missing' : 'root_unreadable'); return result; }
  const matching = ledger.db.prepare('SELECT id,status FROM tickets WHERE lower(substr(id,-8))=?');
  for (const name of names.filter(name => name.startsWith('yuan-'))) {
    const suffix = ticketSuffix.exec(name)?.[1];
    if (!suffix) { skip(name, 'unparseable'); continue; }
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) { skip(name, 'symlink'); continue; }
      if (!stat.isDirectory()) { skip(name, 'not_directory'); continue; }
      if (!platform.files.mine(stat)) { skip(name, 'owner_mismatch'); continue; }
      const tickets = matching.all(suffix) as { id: string; status: string }[];
      // 八位后缀可能碰撞；只要任一同后缀票没结束，就保留。
      // 临时目录由所有 core 共用（手测、真数据、开发实例）；本账本查不到的票可能是别的 core 正在跑的，不删。
      if (!tickets.length) { skip(name, 'ticket_unknown'); continue; }
      if (tickets.some(t => t.status !== 'ended')) { skip(name, 'ticket_active'); continue; }
      rmSync(path, { recursive: true, maxRetries: 10 });
      result.removed++; result.details.push({ name, reason: 'ticket_ended' });
    } catch { skip(name, 'cleanup_error'); }
  }
  return result;
}
