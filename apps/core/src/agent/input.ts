import { folderLine, folderOfLine, type AssistantMessage, type MessageAbout, type MessageEntity, type CoreEvent, type UserMessage, type Via } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import { assignEpisode, chars, recordAttention } from '../episodes/episodes.ts';
import { recordFiles, withFileLines } from './attachments.ts';
import { channelSend } from './turns.ts';
import { autoTitle, convThread } from '../conversations/store.ts';
import type { YuanApi } from './types.ts';

// 话进元的唯一入口：先落盘（流水 → 账本），再叫醒元。看板、渠道、定时器都走这里。
export function acceptInput(deps: { writer: MemoryWriter; ledger: Ledger; yuan: Pick<YuanApi, 'kick'> },
  input: { source: 'chat'; via: Via; text: string; threadId?: string; platformMsgId?: string; files?: string[]; folders?: string[]; conv?: string; replyTo?: string; about?: MessageAbout; entities?: MessageEntity[] } | { source: 'schedule'; runId?: string; scheduleName: string; text: string; conv?: string }): UserMessage {
  const files = input.source === 'chat' ? input.files ?? [] : [];
  const folders = input.source === 'chat' ? input.folders ?? [] : [];
  // 别的对话的话落在它自己的线程上，账本按线程号认出是哪条对话（迁移 0047 的触发器）。
  const user = input.source === 'chat'
    ? deps.writer.user([withFileLines(input.text, files), ...folders.map(folderLine)].filter(Boolean).join('\n'),
      input.conv !== undefined ? convThread(input.conv) : input.threadId ?? 'thr-main', input.via, input.conv, input.replyTo, input.about, input.entities, {
        ...(input.platformMsgId !== undefined && { platform_msg_id: input.platformMsgId }),
        // 主人自己打的字也可能长得像这一行，记下有几行是真的。
        ...((folders.length || input.text.split('\n').some((l) => folderOfLine(l) !== null)) && { folder_lines: folders.length }),
      })
    : deps.writer.user(input.text, input.conv !== undefined ? convThread(input.conv) : 'thr-main', `schedule:${input.scheduleName}`, input.conv);
  deps.ledger.recordUser(user);
  if (input.source === 'chat') {
    recordFiles(deps.ledger, user.event_id, files, user.recorded_at);
    // 「事」只在主线上归；别的对话的第一句话顺手当标题（主人改过名就不动）。
    typed(deps.ledger, user, input.conv === undefined ? assignEpisode(deps.ledger, user.event_id) : null, input.text);
    if (input.conv !== undefined) deps.ledger.db.prepare("UPDATE conversations SET title=? WHERE id=? AND title=''").run(autoTitle(input.text), input.conv);
  }
  // kick 可能同步开轮。让 onTurnStart 在构造晨晚报背景前就能找到这次运行。
  if (input.source === 'schedule' && input.runId)
    deps.ledger.db.prepare('UPDATE schedule_runs SET inbound_id=? WHERE id=?').run(user.event_id,input.runId);
  deps.yuan.kick();
  return user;
}

/** 代码直接回的话（批、拒、停、绑定码）。全程同步：落盘和回复之间没有 await，正在跑的一轮插不进这一句。 */
export function answerByCode(deps: { writer: MemoryWriter; ledger: Ledger; emit: (e: CoreEvent) => void },
  o: { via: Via; text: string; threadId?: string; conv?: string; platformMsgId?: string; files?: string[]; entities?: MessageEntity[]; reply: string | null; episodeId?: string | null }): { user: UserMessage; reply: AssistantMessage | null } {
  const { writer, ledger } = deps;
  const thread = o.conv !== undefined ? convThread(o.conv) : o.threadId ?? 'thr-main';
  const files = o.files ?? [];
  const user = writer.user(withFileLines(o.text, files), thread, o.via, o.conv, undefined, undefined, o.entities, o.platformMsgId === undefined ? {} : { platform_msg_id: o.platformMsgId });
  ledger.recordUser(user);
  recordFiles(ledger, user.event_id, files, user.recorded_at);
  ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(o.episodeId ?? null, user.event_id);
  typed(ledger, user, o.episodeId ?? null, o.text);
  if (o.reply === null) {
    ledger.db.prepare('UPDATE inbound SET processed=1 WHERE id=?').run(user.event_id);
    return { user, reply: null };
  }
  return { user, reply: replyByCode(deps, { user, via: o.via, reply: o.reply }) };
}

/** 补发上面 answerByCode(reply: null) 落过盘的那条回复（比如等模型把回执说成人话之后）。 */
export function replyByCode(deps: { writer: MemoryWriter; ledger: Ledger; emit: (e: CoreEvent) => void },
  o: { user: UserMessage; via: Via; reply: string }): AssistantMessage {
  const { writer, ledger, emit } = deps;
  const turnId = `turn-${o.user.event_id}`;
  const reply = writer.assistant(o.reply, turnId, [o.user.event_id], o.user.thread_id, o.via, undefined, undefined, undefined, o.user.conv !== undefined ? { conv: o.user.conv } : {});
  ledger.publish(reply, [], o.user.conv === undefined ? channelSend(o.via, `send:${turnId}`, { text: reply.text, files: [], proactive: false, turn_id: turnId }) : []);
  emit({ type: 'chat.done', data: { turn_id: turnId, event_id: reply.event_id, text: reply.text, ok: true, thread_id: reply.thread_id, ...(o.user.conv !== undefined && { conv: o.user.conv }) } });
  return reply;
}

/** 主人打的每个字都算注意力，连「批」「停」也算。 */
function typed(ledger: Ledger, user: UserMessage, episodeId: string | null, text = user.text): void {
  recordAttention(ledger, { episodeId, kind: 'type', units: chars(text), via: user.channel ?? 'web', ref: user.event_id, at: user.recorded_at });
}
