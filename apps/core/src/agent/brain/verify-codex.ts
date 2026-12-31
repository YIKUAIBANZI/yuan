import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../../ledger/db.ts';
import { CodexBrain } from './codex.ts';

// 只在候选安装目录运行。独立账本和 HOME，连旧会话的 PID 都看不到。
export async function verifyCodex(bin: string[], expected: string, required?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-check-codex-'));
  const ledger = new Ledger(dataDir);
  const brain = new CodexBrain({ dataDir, db: ledger.db, bin, env: { HOME: dataDir, PATH: process.env.PATH } });
  try {
    const { version } = await brain.about();
    if (version !== expected) throw new Error('无法确认候选 Codex 版本 ' + expected);
    const models = (await brain.listModels()).map(m => m.id).filter(id => typeof id === 'string' && id.trim());
    if (!models.length) throw new Error('候选 Codex 未列出模型');
    if (required && !models.includes(required)) throw new Error('候选 Codex 未列出 ' + required);
    return { version, models };
  } finally {
    await brain.close();
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10 });
  }
}
