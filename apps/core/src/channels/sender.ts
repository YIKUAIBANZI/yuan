import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { choices } from '@yuan/shared/choices';
import { asReaction, CHANNEL_CAPS, isVia, VIA_LABELS, type ChannelId, type ChannelSendPayload, type CoreEvent, type Effect, type Via } from '@yuan/shared';
import type { YuanApi } from '../agent/types.ts';
import type { Ledger } from '../ledger/db.ts';
import { getSetting } from '../settings/store.ts';
import { filesOnMacText } from './approval-text.ts';
import type { ChannelManager } from './manager.ts';
import { renderParts } from './render.ts';
import { addSys } from './sys.ts';
import { chars, recordAttention, turnEpisode } from '../episodes/episodes.ts';

const PART_GAP_MS = 300;
const LAST_ATTEMPT = 5;

type SenderDeps = { ledger: Ledger; manager: ChannelManager; emit: (e: CoreEvent) => void; log: (text: string) => void };

/** outbox 里 channel_send 的执行器：来话渠道优先，主动消息发不出去按最近顺序换渠道。 */
export function createSender(d: SenderDeps): (effect: Effect) => Promise<unknown> {
  const { ledger, manager, emit } = d;
  return async (effect) => {
    const p = JSON.parse(effect.payload) as ChannelSendPayload;
    const first = p.via as ChannelId;
    const ordered = Boolean(getSetting(ledger, 'channels.order')?.length);
    const candidates = p.proactive ? proactiveCandidates(ledger, manager, first) : [first];
    let failed: ChannelId | null = null;
    for (const via of candidates) {
      if (!manager.connected(via)) continue;
      try { await sendAll(d, via, p); }
      catch (error) {
        // 半截发出去的不撤回：换下一个渠道从头发整条。
        d.log(`${via} 没发出去：${error instanceof Error ? error.message : String(error)}`);
        failed = via;
        continue;
      }
      // 按主人排的次序正常发不算「改发」，只有真的发送失败才留这一行。
      const from = ordered ? failed : via !== first ? first : null;
      if (from) addSys(ledger, emit, `${VIA_LABELS[from]}没发出去，改发 ${VIA_LABELS[via]}`, p.turn_id);
      record(ledger, effect.op_id, p, via);
      delivered(ledger, effect.op_id, p, via);
      return { sent_via: via };
    }
    if (effect.attempts < LAST_ATTEMPT) throw new Error('哪个渠道都没发出去');
    addSys(ledger, emit, '哪个渠道都没发出去，只在这里', p.turn_id);
    record(ledger, effect.op_id, p, null);
    return { sent_via: null };
  };
}

/** 主动消息的候选渠道：主人排过次序，连着的按他排的在前；其余按来话渠道优先、最近用过的在先。 */
export function proactiveCandidates(ledger: Ledger, manager: ChannelManager, first: Via): ChannelId[] {
  const mine = (getSetting(ledger, 'channels.order') ?? []).filter(c => isVia(c) && c !== 'web' && manager.connected(c as ChannelId)) as ChannelId[];
  return [...new Set([...mine, ...(first === 'web' ? [] : [first]), ...others(ledger, manager, first)])];
}

function others(ledger: Ledger, manager: ChannelManager, first: Via): ChannelId[] {
  const rows = ledger.db.prepare('SELECT channel FROM channel_bindings WHERE channel!=? ORDER BY last_at DESC').all(first) as { channel: string }[];
  return rows.map(r => r.channel).filter((c): c is ChannelId => isVia(c) && c !== 'web' && manager.connected(c as ChannelId));
}

async function sendAll(d: Omit<SenderDeps, 'emit'>, via: ChannelId, p: ChannelSendPayload): Promise<void> {
  const adapter = d.manager.adapter(via);
  const to = d.manager.target(via);
  // 刚查过连着；这一下被断开就算没发出去，换下一个渠道。
  if (!adapter || !to) throw new Error(`${via} 刚断开`);
  const caps = CHANNEL_CAPS[via];
  let body = p.text;
  const emoji = p.react_to === undefined ? null : asReaction(p.text);
  // 来话得是这个渠道的：主动消息换了渠道，那边没有这句可点。
  const on = p.react_to === undefined ? undefined : d.ledger.db.prepare('SELECT via,platform_msg_id FROM inbound WHERE id=?').get(p.react_to) as { via: string; platform_msg_id: string | null } | undefined;
  if (emoji && caps.reactions && adapter.react && on?.via === via && on.platform_msg_id) {
    try { await adapter.react(to, on.platform_msg_id, emoji); body = ''; }
    catch (error) { d.log(`${via} 表情没点上，改发文字：${error instanceof Error ? error.message : String(error)}`); }
  }
  // 渠道没有钮：选项改成整条最后几行字，排在文件说明后面。
  const said = choices(body);
  const files = caps.files || !p.files.length ? '' : filesOnMacText(p.files.map(path => ({ path, size: statSync(path).size })));
  const text = [said.text, files, said.options.map(o => `· ${o}`).join('\n')].filter(Boolean).join('\n\n');
  const parts = text ? renderParts(text, caps.format, caps.maxChars) : [];
  for (const [i, part] of parts.entries()) {
    if (i) await sleep(PART_GAP_MS);
    await adapter.send(to, { kind: 'text', text: part });
  }
  if (caps.files) for (const path of p.files) await adapter.send(to, { kind: 'file', path, name: basename(path) });
}

function record(ledger: Ledger, opId: string, p: ChannelSendPayload, sentVia: string | null): void {
  ledger.db.prepare('INSERT OR REPLACE INTO deliveries(op_id,turn_id,target,sent_via,created_at) VALUES(?,?,?,?,?)')
    .run(opId, p.turn_id, p.via, sentVia, new Date().toISOString());
}

const SWITCH_SILENCE_MS = 10 * 60_000;

/** 送到主人手机上的字算他要读的；主人静了十分钟以上元主动开口，算把他拉回来一次。 */
function delivered(ledger: Ledger, opId: string, p: ChannelSendPayload, via: ChannelId): void {
  const episodeId = turnEpisode(ledger, p.turn_id);
  const at = new Date();
  recordAttention(ledger, { episodeId, kind: 'read', units: chars(p.text), via, ref: opId, at: at.toISOString() });
  if (!p.proactive) return;
  const last = ledger.db.prepare("SELECT created_at FROM inbound WHERE source='chat' ORDER BY rowid DESC LIMIT 1").get() as { created_at: string } | undefined;
  if (!last || at.getTime() - Date.parse(last.created_at) >= SWITCH_SILENCE_MS)
    recordAttention(ledger, { episodeId, kind: 'switch', units: 1, via, ref: opId, at: at.toISOString() });
}

/** 元一轮开始时在来话渠道上打「正在输入」，结束时收起。失败只记日志。 */
export function wireTyping(yuan: Pick<YuanApi, 'onTurnStart' | 'onTurnEnd'>, d: Omit<SenderDeps, 'emit'>): void {
  const { ledger, manager } = d;
  const open = new Map<string, { via: ChannelId; replyTo?: string }>();
  const typing = (via: ChannelId, on: boolean, replyTo?: string) => {
    const adapter = manager.adapter(via);
    const to = manager.target(via);
    if (!adapter?.typing || !to || !manager.connected(via)) return;
    adapter.typing(to, on, replyTo).catch((error: unknown) => d.log(`${via} 打字中没成：${error instanceof Error ? error.message : String(error)}`));
  };
  yuan.onTurnStart((t) => {
    if (t.via === 'web' || t.source !== 'chat') return;
    const last = t.inboundIds.at(-1);
    const replyTo = last ? (ledger.db.prepare('SELECT platform_msg_id FROM inbound WHERE id=?').get(last) as { platform_msg_id: string | null } | undefined)?.platform_msg_id ?? undefined : undefined;
    open.set(t.turnId, { via: t.via, ...(replyTo && { replyTo }) });
    typing(t.via, true, replyTo);
  });
  yuan.onTurnEnd((end) => {
    const t = open.get(end.turnId);
    if (!t) return;
    open.delete(end.turnId);
    typing(t.via, false, t.replyTo);
  });
}
