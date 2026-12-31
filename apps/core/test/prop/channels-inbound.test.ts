import { expect, it } from 'vitest';
import { reconcile } from '../../src/agent/reconcile.ts';
import { createGateway } from '../../src/channels/gateway.ts';
import { ChannelManager } from '../../src/channels/manager.ts';
import type { ChannelAdapter, Incoming } from '../../src/channels/types.ts';
import { dispatchMessage } from '../../src/commands/dispatch.ts';
import { getSetting } from '../../src/settings/store.ts';
import type { MemoryWriter } from '../../src/memory/writer.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { waitFor } from '../helpers.ts';

/** 绑好 Telegram 的网关；flaky 让下一次写流水失败一次。 */
async function rig(commands: boolean) {
  const f = yuanFixture();
  let failing = false;
  const writer = new Proxy(f.writer, { get: (w, key) => {
    if (key === 'user') return (...a: Parameters<MemoryWriter['user']>) => { if (failing) { failing = false; throw new Error('磁盘满了'); } return w.user(...a); };
    const v = Reflect.get(w, key) as unknown;
    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(w) : v;
  } });
  const tg: ChannelAdapter = { id: 'telegram', binding: 'code', async start(sink) { sink.setState({ state: 'connected' }); }, async stop() {}, async send() {} };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => tg], emit: () => {}, log: () => {} });
  const deps = { dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer, yuan: f.yuan, emit: () => {}, workers: () => undefined, catalogs: { peek: () => [] } as never };
  const receive = createGateway({ ledger: f.ledger, writer, yuan: f.yuan, emit: () => {}, manager, onDecided: () => {}, ...(commands && { dispatch: (input) => dispatchMessage(deps, input) }) });
  manager.start(receive);
  await waitFor(() => manager.view('telegram').state === 'needs_binding');
  const msg = (platformMsgId: string, text: string): Incoming => ({ channel: 'telegram', platformMsgId, sender: 'owner', senderLabel: 'o', chatId: 'c', text, files: [] });
  await receive(msg('bind', manager.bindCode('telegram') as string));
  const chat = () => f.ledger.db.prepare("SELECT body,platform_msg_id FROM inbound WHERE source='chat'").all() as { body: string; platform_msg_id: string | null }[];
  return { ...f, receive, msg, chat, failNext: () => { failing = true; } };
}

it('正常落盘的消息重推几次都只收一次命令只执行一次', async () => {
  const r = await rig(true);
  for (let i = 0; i < 3; i++) await r.receive(r.msg('m1', '/pulse'));
  expect(getSetting(r.ledger, 'pulse')).toBe(false);
  expect(r.chat()).toEqual([{ body: '/pulse', platform_msg_id: 'm1' }]);
});

it('落盘失败后平台重推同一条命令副作用仍只发生一次', async () => {
  const r = await rig(true);
  r.failNext();
  await expect(r.receive(r.msg('m1', '/pulse'))).rejects.toThrow('磁盘满了');
  await r.receive(r.msg('m1', '/pulse'));
  expect(r.ledger.db.prepare("SELECT count(*) FROM setting_changes WHERE key='pulse'").pluck().get()).toBe(1);
});

it('命令落了盘却没执行成，回一句带原因的话，重推也不再执行', async () => {
  const r = await rig(true);
  r.ledger.db.exec("CREATE TRIGGER cut BEFORE INSERT ON settings WHEN NEW.key='pulse' BEGIN SELECT RAISE(ABORT, '写不进去'); END");
  await r.receive(r.msg('m1', '/pulse'));
  r.ledger.db.exec('DROP TRIGGER cut');
  await r.receive(r.msg('m1', '/pulse'));
  expect(getSetting(r.ledger, 'pulse')).toBeUndefined();
  expect(r.archive().flatMap((e) => e.type === 'assistant_message' ? [e.text] : [])).toEqual(['没执行成：写不进去']);
});

it('写了流水、账本没记上就断掉，重推仍只有一条来话', async () => {
  const r = await rig(false);
  r.ledger.db.exec("CREATE TRIGGER cut BEFORE INSERT ON inbound BEGIN SELECT RAISE(ABORT, '断在两句之间'); END");
  await expect(r.receive(r.msg('m1', '帮我看看'))).rejects.toThrow('断在两句之间');
  r.ledger.db.exec('DROP TRIGGER cut');
  reconcile(r.dataDir, r.config.agent.device_id, r.ledger);
  await r.receive(r.msg('m1', '帮我看看'));
  await r.yuan.settled();
  expect(r.chat()).toHaveLength(1);
});
