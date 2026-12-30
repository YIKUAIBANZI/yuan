import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGateway } from '../src/channels/gateway.ts';
import type { ChannelManager } from '../src/channels/manager.ts';
import type { Incoming } from '../src/channels/types.ts';
import { yuanFixture } from './agent-helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const manager = { binding: () => ({ owner_id: 'owner', chat_id: 'chat-1', context_token: null }), refresh: () => {} } as unknown as ChannelManager;

function rig() {
  const f = yuanFixture();
  const dir = mkdtempSync(join(tmpdir(), 'yuan-gw-conc-')); dirs.push(dir);
  const voice = join(dir, 'v.ogg'); writeFileSync(voice, 'x');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: () => {}, manager, onDecided: () => {}, transcribe: async () => { await gate; return '帮我看看'; } });
  const msg = (platformMsgId: string): Incoming => ({ channel: 'telegram', platformMsgId, sender: 'owner', senderLabel: 'ow…er', chatId: 'chat-1', text: '[语音]', files: [voice] });
  const rows = () => f.ledger.db.prepare("SELECT platform_msg_id FROM inbound WHERE via='telegram'").all();
  const events = () => f.archive().filter((e) => e.type === 'user_message');
  return { ...f, receive, msg, release, rows, events };
}

it('同一平台消息号并发投两次（转写还没完）：只落一条流水一条入站，第二次直接返回', async () => {
  const r = rig();
  const first = r.receive(r.msg('tg-1'));
  await expect(r.receive(r.msg('tg-1'))).resolves.toBeUndefined();
  r.release();
  await first;
  expect(r.rows()).toEqual([{ platform_msg_id: 'tg-1' }]);
  expect(r.events()).toHaveLength(1);
});

it('第一次落盘失败：同号重投能正常落盘', async () => {
  const r = rig();
  r.release();
  r.ledger.db.exec("CREATE TRIGGER no_chat BEFORE INSERT ON inbound BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await expect(r.receive(r.msg('tg-2'))).rejects.toThrow('disk full');
  expect(r.rows()).toEqual([]);
  r.ledger.db.exec('DROP TRIGGER no_chat');
  await r.receive(r.msg('tg-2'));
  expect(r.rows()).toEqual([{ platform_msg_id: 'tg-2' }]);
});
