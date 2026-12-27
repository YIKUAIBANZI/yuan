// 流水写了回复、账本没写就崩：启动重放要把渠道发送补齐，轮由 recoverInterrupted 收成 replied。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { reconcile } from '../src/agent/reconcile.ts';
import { attachFile, openTurn } from '../src/agent/turns.ts';
import { yuanFixture } from './agent-helpers.ts';

// 崩在流水和账本之间：来话已落盘、轮在跑、流水里有这轮的回复，账本里没有。
function crashed(f: ReturnType<typeof yuanFixture>) {
  const user = f.writer.user('帮我查一下', 'thr-main', 'telegram');
  f.ledger.recordUser(user);
  const turnId = `turn-${user.event_id}`;
  openTurn(f.ledger, { id: turnId, via: 'telegram', source: 'chat', at: new Date().toISOString() });
  f.ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?').run(turnId, user.event_id);
  f.writer.assistant('查到了', turnId, [user.event_id], 'thr-main', 'telegram');
  return turnId;
}
const turnStatus = (f: ReturnType<typeof yuanFixture>, id: string) => (f.ledger.db.prepare('SELECT status FROM turns WHERE id=?').get(id) as { status: string }).status;

it('重放补发：跑两遍 outbox 只有一条 send，之后恢复把轮收成 replied，不调模型、不多发', async () => {
  const f = yuanFixture();
  const turnId = crashed(f);
  expect(f.ledger.hasReply(turnId)).toBe(false);
  reconcile(f.dataDir, f.config.agent.device_id, f.ledger);
  reconcile(f.dataDir, f.config.agent.device_id, f.ledger);
  expect(f.sends()).toMatchObject([{ op: `send:${turnId}`, via: 'telegram', text: '查到了', files: [] }]);
  expect(f.ledger.hasReply(turnId)).toBe(true);
  expect(turnStatus(f, turnId)).toBe('running');
  const y = f.open();
  await y.recoverInterrupted();
  expect(turnStatus(f, turnId)).toBe('replied');
  expect(f.fake.requests).toHaveLength(0);
  expect(f.sends()).toHaveLength(1);
  expect(f.replies()).toHaveLength(1);
});

it('这一轮交过文件：补发带上文件', () => {
  const f = yuanFixture();
  const turnId = crashed(f);
  const dir = mkdtempSync(join(tmpdir(), 'yuan-recon-file-'));
  const path = join(dir, '报告.txt'); writeFileSync(path, '内容');
  attachFile(f.ledger, turnId, path, new Date().toISOString());
  reconcile(f.dataDir, f.config.agent.device_id, f.ledger);
  expect(f.sends()).toMatchObject([{ op: `send:${turnId}`, via: 'telegram', text: '查到了', files: [path] }]);
});
