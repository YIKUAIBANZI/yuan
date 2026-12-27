import { MAIN_CONV } from '@yuan/shared';
import type { AssistantMessage, BotProposal, HandBack, ReplySplit, RoutineProposal, SkillCard, Via } from '@yuan/shared';
import type { BrainId } from '../brain/types.ts';
import { dispatchReceipts } from '../../ledger/receipts.ts';
import { settleByReport } from '../../bots/assign.ts';
import { channelSend, endTurn, relayTurnId, replyEffects } from '../turns.ts';
import { stoppedPrompt } from '../voice.ts';
import type { TurnOutcome } from '../types.ts';
import { STOPPED_TEXT } from './failures.ts';
import { lastChat, type Pin, type Relay, type Turn } from './turn.ts';
import type { RunState } from './state.ts';
import type { Background } from './background.ts';

/** 把元的话落到流水和账本上、推给看板和渠道。 */
export class Publisher {
  // 停掉那一轮的「停了」还在后台写：一条对话至多一句，键和 turns 一样。
  private readonly stopReplies = new Map<string, () => void>();
  readonly stopVoices = new Set<Promise<void>>();
  readonly state: RunState;
  readonly background: Background;
  /** 结清一张票之后要再排一遍队。 */
  readonly kick: () => void;
  constructor(state: RunState, background: Background, kick: () => void) {
    this.state = state;
    this.background = background;
    this.kick = kick;
  }
  /** 这条对话还有没说出口的「停了」就现在发掉。 */
  flushStop(conv: string | undefined): void { this.stopReplies.get(conv ?? MAIN_CONV)?.(); }
  /** 先写流水再写账本；channel_send 和回复同一事务入队。崩在两者之间时重放会找到流水里那条，不重复说。 */
  publishReply(o: { turnId: string; text: string; inboundIds: string[]; threadId: string; via: Via; proactive: boolean; files: string[]; hand?: HandBack | undefined; status?: TurnOutcome; brain?: BrainId; reactionTo?: string;
    pins?: (Pin & { via: Via })[]; conv?: string | undefined; splits?: ReplySplit[]; bot?: { id: string; name: string; conv: string } | undefined; proposal?: BotProposal | undefined; routine?: RoutineProposal | undefined; card?: SkillCard | undefined; opened?: { conv: string; title: string } | undefined;
    /** bot 的定时轮：话留在它的对话里，主人用着别的渠道时另署它的名字在主线落一句、发过去。 */
    relay?: Relay | undefined;
    /** 和回复同一事务做完的事：bot 做交来的活那一轮，票走到下一步、交回元。 */
    also?: () => void }): AssistantMessage {
    const { ledger, writer, emit } = this.state.options;
    this.flushStop(o.conv);
    const extra = o.conv !== undefined ? { conv: o.conv } : {};
    const event = this.state.savedReply(o.turnId) ?? writer.assistant(o.text, o.turnId, o.inboundIds, o.threadId, o.via, o.proactive, o.brain, o.reactionTo, { ...extra, ...(o.splits && { splits: o.splits }), ...(o.bot && { bot: o.bot }), ...(o.proposal && { bot_proposal: o.proposal }), ...(o.routine && { routine_proposal: o.routine }), ...(o.card && { skill_card: o.card }), ...(o.opened && { opened: o.opened }) });
    // 主线那句按自己的轮号找：崩在两句之间时重放不重复写、不重复发。
    const relayId = relayTurnId(o.turnId);
    const relayed = o.relay && o.relay.via !== 'web' ? this.state.savedReply(relayId)
      ?? writer.assistant(`${o.relay.bot.name}：${event.text}`, relayId, o.inboundIds, 'thr-main', o.relay.via, true, o.brain, undefined, { bot: o.relay.bot }) : undefined;
    // 点表情从流水事件上取：崩溃重放走 savedReply 时也带得上。
    const reaction = event.reaction_to !== undefined ? { reaction_to: event.reaction_to } : {};
    let settled: string[] = [];
    ledger.db.transaction(() => {
      ledger.publish(event, dispatchReceipts(ledger, o.turnId, o.inboundIds), replyEffects(ledger, event, { inboundIds: o.inboundIds, files: o.files, relayed }));
      if (relayed) ledger.publish(relayed);
      o.also?.();
      // bot 对它派的工人的汇报说的这句：名下工人都结束了，这件活连同这句交回元。
      settled = settleByReport(ledger, o.inboundIds, event.text, o.files, o.hand);
      endTurn(ledger, o.turnId, o.status ?? 'replied', this.state.now().toISOString());
    })();
    for (const id of settled) this.state.options.taskUpdated?.(id);
    if (settled.length) queueMicrotask(() => this.kick());
    if (relayed) emit({ type: 'chat.done', data: { turn_id: relayed.turn_id, event_id: relayed.event_id, text: relayed.text, ok: true, thread_id: relayed.thread_id } });
    // 主事件先落：savedReply 按 turn_id 找第一条，看板收到 chat.done 去重读消息时这些也已在。
    for (const p of o.pins ?? []) {
      const pin = writer.assistant(p.emoji, o.turnId, [p.to], o.threadId, p.via, false, o.brain, p.to, extra);
      ledger.publish(pin, [], channelSend(p.via, `react:${o.turnId}:${p.to}`, { text: p.emoji, files: [], proactive: false, turn_id: o.turnId, react_to: p.to }));
    }
    emit({ type: 'chat.done', data: { turn_id: o.turnId, event_id: event.event_id, text: event.text, ok: true, thread_id: event.thread_id, ...reaction, ...extra } });
    this.background.compactLater(o.threadId, o.conv);
    // 「停了」那句不是结果，停的那一刻已经记过。
    if (o.status !== 'stopped') this.background.activityLater(o.turnId, o.status ?? 'replied', event.text);
    return event;
  }
  republish(turnId: string): void {
    const published = this.state.savedReply(turnId);
    if (!published) throw new Error('回复账本缺少流水事实');
    this.state.options.ledger.publish(published);
    this.state.options.ledger.db.prepare("UPDATE turns SET status='replied',ended_at=? WHERE id=? AND status='running'").run(this.state.now().toISOString(), turnId);
    this.background.activityLater(turnId, 'replied', published.text);
  }
  /** 「停了」在后台说成元的话再发；有别的话要落下来时改发现成那句，只发一次。 */
  sayStopped(turn: Turn, inboundIds: string[], via: Via): void {
    const key = turn.conv ?? MAIN_CONV;
    const quote = lastChat(turn)?.body;
    const cut = new AbortController();
    let said = false;
    const say = (text: string) => {
      if (said) return;
      said = true;
      this.stopReplies.delete(key);
      cut.abort();
      this.publishReply({ turnId: turn.id, text, inboundIds, threadId: turn.threadId, via, proactive: false, files: turn.files, status: 'stopped', conv: turn.conv, bot: turn.made, proposal: turn.proposed, routine: turn.routine, card: turn.card, opened: turn.opened });
    };
    this.stopReplies.set(key, () => say(STOPPED_TEXT));
    const p = this.state.voice({ prompt: stoppedPrompt({ ...(quote && { quote }), ...(turn.scheduleName && { schedule: turn.scheduleName }) }), fallback: STOPPED_TEXT, turnId: turn.id, episodeId: turn.episodeId, signal: cut.signal })
      .then(say).catch((error: unknown) => { this.state.logError('stop_reply_failed', error, { turn_id: turn.id }); })
      .finally(() => this.stopVoices.delete(p));
    this.stopVoices.add(p);
  }
}
