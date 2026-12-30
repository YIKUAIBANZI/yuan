// 只有账本、没有工人的最小现场：性质测试要成百上千个状态，起 git 仓库太慢。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';

export function bare() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-inv2-'));
  const ledger = new Ledger(dir);
  const tickets = new Tickets(ledger);
  let n = 0;
  const plain = (title = 't', taskDir?: string) => {
    const at = taskDir ?? join(dir, `task-${n}`);
    mkdirSync(at, { recursive: true });
    return tickets.dispatch(`bare:${n++}`, { title, goal: 'g', repo: null, taskDir: at, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  };
  const all = <T = Record<string, unknown>>(sql: string, ...args: unknown[]) => ledger.db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: unknown[]) => ledger.db.prepare(sql).run(...args);
  const close = () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); };
  /** 每个例子跑完原样退回，省掉重建账本。 */
  const scratch = <T>(body: () => T): T => {
    ledger.db.exec('SAVEPOINT example');
    try { return body(); } finally { ledger.db.exec('ROLLBACK TO example'); ledger.db.exec('RELEASE example'); }
  };
  return { dir, ledger, tickets, plain, all, run, close, scratch };
}
