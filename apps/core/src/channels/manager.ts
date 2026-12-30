import { randomInt } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHANNEL_IDS, VIA_LABELS, type ChannelId, type ChannelState, type ChannelView, type CoreEvent } from '@yuan/shared';
import type { SecretName } from '../secrets.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { emitInbox } from '../ledger/inbox.ts';
import { saveInbox } from '../agent/attachments.ts';
import { getSetting, setSetting } from '../settings/store.ts';
import { addSys } from './sys.ts';
import type { ChannelAdapter, ChannelSink, Incoming, OutTarget, StatePatch } from './types.ts';

export type Binding = { channel: ChannelId; owner_id: string; owner_label: string; chat_id: string; context_token: string | null; bound_at: string; last_at: string | null };
export type ChannelFactory = () => ChannelAdapter;
const CODE_TTL_MS = 10 * 60_000;
type SecretField = { id: SecretName; label: string };
/** 靠密钥连的渠道：看板上给哪几格、去哪拿。第一格冒号前那段认得出是哪个机器人（Telegram 的机器人号、飞书的 App ID）。 */
export const KEYED: Partial<Record<ChannelId, { fields: [SecretField, ...SecretField[]]; url: string }>> = {
  telegram: { fields: [{ id: 'telegram-bot-token', label: 'Bot token' }], url: 'https://t.me/BotFather' },
  feishu: { fields: [{ id: 'feishu-app-id', label: 'App ID' }, { id: 'feishu-app-secret', label: 'App Secret' }], url: 'https://open.feishu.cn/app' },
};

/** 持有四个适配器：起停、连接状态、绑定码、看板上的 ChannelView。 */
export class ChannelManager {
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  /** 每个渠道最近一次「停掉旧实例」；没停完不起新的，两个一起收会抢消息。 */
  private readonly closing = new Map<ChannelId, Promise<void>>();
  private readonly raw = new Map<ChannelId, StatePatch>();
  private readonly shown = new Map<ChannelId, ChannelView>();
  private readonly codes = new Map<ChannelId, { code: string; timer: NodeJS.Timeout }>();
  private receive: (msg: Incoming) => Promise<void> = async () => {};
  // 停完以后 core 接着关账本；还在连的适配器这时才报起不来或掉线，状态不再记，否则写已关的账本抛错、进程以 1 退出。
  private stopped = false;
  private readonly o: { ledger: Ledger; dataDir: string; factories: ChannelFactory[]; /** 这份元没带的渠道，看板上不列。 */ missing?: ChannelId[]; emit: (e: CoreEvent) => void; log: (text: string) => void };
  constructor(o: ChannelManager['o']) { this.o = o; }

  start(receive: (msg: Incoming) => Promise<void>): void {
    this.receive = receive;
    for (const factory of this.o.factories) {
      const adapter = factory();
      this.factoryOf.set(adapter.id, factory);
      if (!this.isOff(adapter.id)) this.launch(adapter);
    }
  }
  async stop(): Promise<void> {
    for (const { timer } of this.codes.values()) clearTimeout(timer);
    // 连正在重连的一起作废，不然它等完又起一个没人停的。
    await Promise.all([...this.factoryOf.keys()].map(id => this.retire(id)));
    this.stopped = true;
  }
  adapter(id: ChannelId): ChannelAdapter | undefined { return this.adapters.get(id); }
  binding(id: ChannelId): Binding | undefined {
    return this.o.ledger.db.prepare('SELECT * FROM channel_bindings WHERE channel=?').get(id) as Binding | undefined;
  }
  target(id: ChannelId): OutTarget | undefined {
    const b = this.binding(id);
    return b && { chatId: b.chat_id, ...(b.context_token && { contextToken: b.context_token }) };
  }
  connected(id: ChannelId): boolean { return this.view(id).state === 'connected'; }
  /** 现在发得过去：连着，而且微信那样要先有来话的已经有了。 */
  sendable(id: ChannelId): boolean { return this.connected(id) && (!this.adapters.get(id)?.needsContext || !!this.binding(id)?.context_token); }
  /** 当前绑定码；只在等绑定时有。 */
  bindCode(id: ChannelId): string | undefined { return this.view(id).bind_code; }

  view(id: ChannelId): ChannelView {
    const adapter = this.adapters.get(id);
    const raw = this.raw.get(id) ?? { state: 'off' };
    const b = this.binding(id);
    // 适配器只知道连没连上；code 渠道连上了但还没主人，看板上是等绑定。
    const state: ChannelState = raw.state === 'connected' && adapter?.binding === 'code' && !b ? 'needs_binding' : raw.state;
    if (state !== 'needs_binding') this.dropCode(id);
    const paused = state === 'off' && this.isOff(id);
    return {
      id, label: VIA_LABELS[id], state, owner: b?.owner_label ?? null,
      ...KEYED[id],
      ...(KEYED[id] && !paused && (state === 'off' || raw.setup) && { setup: true as const }),
      ...(paused && { paused: true as const }),
      ...(adapter?.binding === 'scan' && state === 'off' && { login: true as const }),
      ...(adapter?.needsContext && b && !b.context_token && { speak_first: true as const }),
      ...(state === 'needs_binding' && { bind_code: this.code(id) }),
      ...(state === 'needs_scan' && raw.qr && { qr: raw.qr }),
      ...(raw.error && state !== 'connected' && { error: raw.error }),
    };
  }
  views(): ChannelView[] { return CHANNEL_IDS.filter(id => !this.o.missing?.includes(id)).map(id => this.view(id)); }

  /** 主人发对了码，或扫码登录成功。覆盖旧主人。 */
  bind(id: ChannelId, owner: { id: string; label: string; chatId: string; contextToken?: string }): void {
    const at = new Date().toISOString();
    this.o.ledger.db.prepare('INSERT OR REPLACE INTO channel_bindings(channel,owner_id,owner_label,chat_id,context_token,bound_at,last_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, owner.id, owner.label, owner.chatId, owner.contextToken ?? null, at, at);
    this.refresh(id);
  }
  /** 主人断开：扫码的登出；靠密钥的停掉适配器、记下不再连，密钥留着。 */
  async disconnect(id: ChannelId): Promise<void> {
    const unbind = () => this.o.ledger.db.prepare('DELETE FROM channel_bindings WHERE channel=?').run(id);
    if (!KEYED[id]) {
      // 正在重连的等新实例起来再登出，不然登录态还在，它又连上了。
      await this.closing.get(id);
      await this.adapters.get(id)?.logout?.();
      unbind();
      this.refresh(id);
      return;
    }
    const stopped = this.retire(id);
    unbind();
    this.setOff(id, true);
    this.setState(id, { state: 'off' });
    await stopped;
  }
  reconnect(id: ChannelId): Promise<void> { return this.renew(id, false); }
  /** 重连，或存了新密钥换上：换一个新实例，适配器 stop 以后不保证还能再 start。other：换成了另一个机器人，旧主人、旧游标和旧消息号都不作数（飞书的 open_id 按应用给，Telegram 的 update_id、message_id 按机器人排），重新发码绑定。 */
  async renew(id: ChannelId, other: boolean): Promise<void> {
    this.setOff(id, false);
    const stopped = this.retire(id);
    this.setState(id, { state: 'connecting' });
    await stopped;
    if (other) {
      for (const table of ['channel_bindings', 'channel_cursors']) this.o.ledger.db.prepare(`DELETE FROM ${table} WHERE channel=?`).run(id);
      // 留着的话，新机器人撞上同号的消息会被当成重推丢掉。
      this.o.ledger.db.prepare('UPDATE inbound SET platform_msg_id=NULL WHERE via=?').run(id);
    }
    const factory = this.factoryOf.get(id);
    // 等旧的停下时主人又点了断开或重连：断开就不连，重连由最后那次来起。
    if (!factory || this.isOff(id) || this.closing.get(id) !== stopped) return;
    this.launch(factory());
  }
  /** 先移掉再停：旧实例收尾时报的状态不算，看板也不用等它停完。 */
  private retire(id: ChannelId): Promise<void> {
    const adapter = this.adapters.get(id);
    this.adapters.delete(id);
    const done = Promise.all([this.closing.get(id), adapter?.stop()]).then(() => {});
    this.closing.set(id, done);
    return done;
  }
  async login(id: ChannelId): Promise<boolean> {
    const adapter = this.adapters.get(id);
    if (!adapter?.login) return false;
    await adapter.login();
    return true;
  }

  private readonly factoryOf = new Map<ChannelId, ChannelFactory>();
  private isOff(id: ChannelId): boolean { return (getSetting(this.o.ledger, 'channels.off') ?? []).includes(id); }
  private setOff(id: ChannelId, off: boolean): void {
    if (this.isOff(id) === off) return;
    const rest = (getSetting(this.o.ledger, 'channels.off') ?? []).filter(x => x !== id);
    setSetting(this.o.ledger, 'channels.off', off ? [...rest, id] : rest);
  }
  private launch(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.id, adapter);
    // 适配器要先读钥匙串才报「在连」；这里先报，看板不会闪一下没填过密钥的样子。
    this.setState(adapter.id, { state: 'connecting' });
    void adapter.start(this.sink(adapter.id, adapter)).catch((error: unknown) => {
      this.o.log(`${adapter.id} 起不来：${error instanceof Error ? error.message : String(error)}`);
      if (this.adapters.get(adapter.id) === adapter) this.setState(adapter.id, { state: 'disconnected', error: `${VIA_LABELS[adapter.id]}起不来，看日志。` });
    });
  }
  private sink(id: ChannelId, adapter: ChannelAdapter): ChannelSink {
    const db = this.o.ledger.db;
    const secretsDir = join(this.o.dataDir, 'secrets', id);
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    return {
      receive: (msg) => this.receive(msg),
      // 重连后旧实例可能还在收尾，它报的状态不算。
      setState: (patch) => { if (this.adapters.get(id) === adapter) this.setState(id, patch); },
      bindOwner: (owner) => this.bind(id, owner),
      cursor: () => (db.prepare('SELECT value FROM channel_cursors WHERE channel=?').get(id) as { value: string } | undefined)?.value ?? null,
      setCursor: (value) => { db.prepare('INSERT OR REPLACE INTO channel_cursors(channel,value,updated_at) VALUES(?,?,?)').run(id, value, new Date().toISOString()); },
      secretsDir,
      isOwner: (sender) => this.binding(id)?.owner_id === sender,
      saveInbox: (name, bytes) => saveInbox(this.o.dataDir, name, bytes),
    };
  }
  private setState(id: ChannelId, patch: StatePatch): void {
    if (this.stopped) return;
    this.raw.set(id, patch);
    this.refresh(id);
  }
  /** 重算一个渠道的样子，变了就推；掉线、连上记灰字并开关「需要你」。主人自己断开的只关「需要你」，不记灰字。 */
  refresh(id: ChannelId): void {
    const { ledger, emit } = this.o;
    const before = this.shown.get(id);
    const now = this.view(id);
    if (JSON.stringify(before) === JSON.stringify(now)) return;
    this.shown.set(id, now);
    emit({ type: 'channel.updated', data: now });
    const label = VIA_LABELS[id];
    if (before?.state === 'connected' && (now.state === 'disconnected' || now.state === 'needs_scan')) {
      addSys(ledger, emit, `${label}断开了`);
      ledger.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)")
        .run(newId('inb'), `channel:${id}`, JSON.stringify({ channel: id, state: now.state }), new Date().toISOString());
      emitInbox(ledger, emit);
    }
    if ((now.state === 'connected' || now.state === 'off') && before?.state !== now.state
      && ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE kind='alert' AND ref_id=? AND status='open'").run(`channel:${id}`).changes) {
      if (now.state === 'connected') addSys(ledger, emit, `${label}连上了`);
      emitInbox(ledger, emit);
    }
  }
  private code(id: ChannelId): string {
    const existing = this.codes.get(id);
    if (existing) return existing.code;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    // 过期悄悄换新：看板上直接变成新码，不提示。
    const timer = setTimeout(() => { this.codes.delete(id); this.refresh(id); }, CODE_TTL_MS).unref();
    this.codes.set(id, { code, timer });
    return code;
  }
  private dropCode(id: ChannelId): void {
    const existing = this.codes.get(id);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.codes.delete(id);
  }
}
