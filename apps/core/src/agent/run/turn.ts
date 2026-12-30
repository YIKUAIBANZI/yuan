import type { AgentStatus, ArchiveEvent, BotProposal, HandBack, SkillCard, MessageEntity, Reaction, ReplySplit, RoutineProposal, UserMessage, Via } from '@yuan/shared';
import type { BrainId, BrainTurn } from '../brain/types.ts';
import { isTrial } from '../../bots/routines.ts';
import type { Bot } from '../../bots/store.ts';
import { isFollow } from '../../pulse/store.ts';
import type { Ledger, Inbound } from '../../ledger/db.ts';
import type { PinnedWorker } from '../tools/tasks.ts';
import type { StepLog } from '../turns.ts';
import type { TurnOutcome, TurnSource } from '../types.ts';

/** 正在跑的一轮。batch 会随插话变长；consumed 是真进了模型的那些。 */
export type Turn = { id: string; threadId: string; via: Via;
  /** 同一个专岗手上已经有一件时，另开的那一道：字不往看板上流（那里同时只画一段），说完整句才出现。 */
  lane?: true;
  /** 哪条旁聊的一轮；主线不带。seed 是开旁聊时带走的父对话近况。 */
  conv?: string; seed?: string | null;
  /** 任务栏里添加的那件任务：旁聊带任务标记时它的标题。 */
  task?: string;
  /** 上一轮之后主人在这条对话里点的表情，一行一条：开这一轮时取出并记成已告诉，每次重试都并进现场。 */
  reacted: string[];
  /** bot 的对话或它的旁聊：哪个 bot。made：这一轮应主人的话建的 bot，回复上带它的链接。proposed：这一轮提议的 bot，回复下面带卡。routine：这一轮提议的定时，回复下面带卡。card：这一轮照别人写的存的技能，回复下面带卡。opened：这一轮开的旁聊，只留最后一条。 */
  bot?: Bot; made?: { id: string; name: string; conv: string }; proposed?: BotProposal; routine?: RoutineProposal; card?: SkillCard; opened?: { conv: string; title: string }; handover?: { ask: string; paths: string[] };
  source: TurnSource; scheduleName: string | null; batch: Inbound[]; episodeId: string | null;
  consumed: Set<string>; files: string[]; tools: Map<string, string>; steps: StepLog;
  abort: AbortController; stopVia?: Via; brain?: BrainTurn;
  /** 正在问哪一家；看板状态里带着。 */
  asking?: NonNullable<AgentStatus['brain']>; ended: Promise<void>; release: () => void;
  /** 大脑在跑时主人的话到了：回复从下一条消息起摆到这句下面。 */
  interject?: (id: string) => void;
  /** 这一轮调 jot(asked) 标过的条目；等回复真正发出（replied）时同一事务落库，被打断或沉默不烧条目。 */
  askedRecents: Set<string>;
  /** 这一轮已确定性注入并记过 skill_events 的 /skill 名称，重试不重复记账。 */
  injectedSkills: Set<string>;
  /** bot 在做的那张票：元刚交来的，或它派的工人都结束了、来看结果的；asked 是它这一轮问元的话。working 是没在跑工具时状态那句。 */
  workId?: string; ticket?: { id: string; title: string; asked?: string; peer?: { ticket: string; name: string } };
  /** 这一轮填的交接单：做清单里那一步时、或汇报它派的工人时。 */
  hand?: HandBack; working?: string };
export type ReplayState = Pick<Turn, 'made' | 'proposed' | 'routine' | 'card' | 'opened' | 'files' | 'hand'> & { askedRecents: string[]; asked?: string; peer?: { ticket: string; name: string } };
export type ToolTurn = Pick<Turn, 'id' | 'threadId' | 'via' | 'source' | 'batch' | 'consumed' | 'files' | 'abort' | 'episodeId' | 'conv' | 'bot' | 'made' | 'proposed' | 'routine' | 'card' | 'opened' | 'handover' | 'ticket' | 'askedRecents' | 'workId' | 'hand'>;
/** bot 的定时轮把结果另发到哪、署谁的名。 */
export type Relay = { bot: { id: string; name: string; conv: string }; via: Via };
/** 点在主人某句来话上的一个表情。 */
export type Pin = { emoji: Reaction; to: string };
/** brain：降级大脑回的，回复上带小标。pins：这一轮点的表情，按先后，同一句只留最后一个。 */
export type Result = { kind: TurnOutcome; text: string; brain?: BrainId; pins?: Pin[]; splits?: ReplySplit[]; waitForBrain?: boolean };
/** 那一刻已进模型的主人最后一句。 */
export const lastChat = (turn: Turn) => turn.batch.filter((b) => turn.consumed.has(b.id) && b.source === 'chat').at(-1);

/** 主人 @ 的一个目标；skills 是同一句里的 /技能。 */
export type Mention = Extract<MessageEntity, { type: 'mention' }> & { skills: string[] };
export const said = (events: ArchiveEvent[], ids: Set<string>) => events.filter((e): e is UserMessage => e.type === 'user_message' && ids.has(e.event_id));
export const skillsIn = (m: UserMessage): string[] => [...new Set((m.entities ?? []).filter((x) => x.type === 'skill').map((x) => x.name))];
/** 这几句来话里 @ 过的，按先后。 */
export const mentionsIn = (msgs: UserMessage[], kind?: Mention['target_kind']): Mention[] => msgs.flatMap((m) => (m.entities ?? [])
  .filter((x) => x.type === 'mention').filter((x) => kind === undefined || x.target_kind === kind).map((x) => ({ ...x, skills: skillsIn(m) })));
/** 这一轮只点过一个、第一句就点了：全归它，元填错也盖掉。前面还有没点名的活，或者点过几个：照元填的，不然会把别的活抢过来。 */
export function pinTarget(msgs: UserMessage[], kind: Mention['target_kind'], filled: string | undefined): string | undefined {
  const targets = new Set(mentionsIn(msgs, kind).map((m) => m.target));
  const only = targets.size === 1 ? [...targets][0] : undefined;
  return mentionsIn(msgs.slice(0, 1), kind).length ? only ?? filled : filled ?? only;
}
/** 型号、档位和技能照主人点的。同一个工人点过几次，取和元填的对得上的那次，都对不上取最后一次。 */
export function pinWorker(msgs: UserMessage[], args: { worker?: string | undefined; model?: string | undefined; effort?: string | undefined }): PinnedWorker | undefined {
  const target = pinTarget(msgs, 'worker', args.worker);
  const named = mentionsIn(msgs, 'worker').filter((m) => m.target === target);
  const hit = named.findLast((m) => (m.model ?? args.model) === args.model && (m.effort ?? args.effort) === args.effort) ?? named.at(-1);
  return hit && { worker: hit.target, ...(hit.model !== undefined && { model: hit.model }), ...(hit.effort !== undefined && { effort: hit.effort }), skills: hit.skills };
}
/** bot 自己的定时起的一轮：结果另发到主人的渠道。主人中途插了话就成了聊天轮，照聊天轮只在看板里；他在卡上点的「先跑一次」、它自己的回头看也只在看板里。 */
export function relayOf(ledger: Ledger, turn: Pick<Turn, 'source' | 'bot' | 'batch'>): Relay | undefined {
  return turn.source === 'schedule' && turn.bot && !turn.batch.some((b) => isTrial(ledger.db, b.id) || isFollow(ledger.db, b.id)) ? { bot: { id: turn.bot.id, name: turn.bot.name, conv: turn.bot.conv }, via: ledger.lastVia() } : undefined;
}
