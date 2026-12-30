// 看板上从几份状态算出来的东西：眼前这条在不在忙、头上写什么。纯函数。
import type { AgentStatus, ConversationView, MetaResponse } from '@yuan/shared';
import { plainReply } from '@yuan/shared/choices';
import type { ChatState, LocalMessage } from '../chat-state.ts';
import { reportLine } from '../conclusion.ts';
import { folderName } from '../conversations.ts';
import { ownWords } from '../quote-body.ts';
import { AVATAR_STATUS } from '../ui-state.ts';

/** 眼前这一轮走到哪了。convView 在主线上是 null。 */
export function turnView({ state, conv, onMain, convView, agent, outbox }: {
  state: ChatState; conv: string; onMain: boolean; convView: ConversationView | null; agent: AgentStatus | null; outbox: LocalMessage[];
}) {
  const stopping = state.stopping === conv;
  const failed = state.status === 'failed' && state.failureText !== null;
  // 说完了、等正式那句换上来的不算还在说。
  const streaming = state.stream !== null && state.stream.landing === undefined;
  const waitingReply = !failed && !streaming && (
    state.status === 'running'
    || state.pending.length > 0
    || outbox.some((item) => item.state === 'recorded')
  );
  // 停止钮只在眼前这条这一轮真在跑时出；后台任务在跑不算，那个停不在这里。元的头像和浮标只看主线。
  const mainBusy = agent !== null && agent.turn_id !== null;
  const convBusy = onMain ? mainBusy : convView?.status === 'running';
  // 发出去到 core 回 202 之间那条还在 sending：也算在忙，不然发送钮先闪成话筒再变停。三个点和头像不跟这个提前。
  const working = waitingReply || streaming || convBusy || outbox.some(item => item.state === 'sending');
  // 三个点和停止钮看同一个状态，只是回复的字一出来就让位。刚收尾的那一轮：快照没到之前账面还像在忙，
  // 有回复要来就撑到快照把它换上来，不然立刻收；之后 agent.status 晚到也不再认那一轮。
  const ended = state.ended;
  const typing = state.live && state.stream === null && !failed && (ended?.synced === false ? ended.reply
    : waitingReply || (onMain ? mainBusy && agent.turn_id !== ended?.turnId : convBusy));
  return { stopping, failed, waitingReply, mainBusy, convBusy, working, typing };
}

export const setupHint = (meta: MetaResponse | null): string | null => meta === null ? null
  : !meta.model_configured ? '未配置模型'
  : !meta.key_present ? '模型 key 缺失'
  : null;

/** 左栏元那一行下面的最后一句。 */
export function mainLastSaid(state: ChatState, onMain: boolean, main: ConversationView | null, titles: readonly string[]): { text: string; at: string | null } | null {
  if (!onMain) return main?.last ?? null;
  const said = state.messages.findLast(m => !m.reaction_to && !m.handoff);
  return said ? { text: said.actor === 'yuan' ? reportLine(plainReply(said.text), titles) : ownWords(said.text), at: said.occurred_at ?? null } : null;
}

/** 头上那一行：元的旁聊写「旁聊」，bot 闲着和元一样写「待命中」，它的旁聊写「旁聊 · 名字」，直连对话写哪家在哪个文件夹，它的旁聊写「旁聊 · 文件夹」。
 *  直连对话还没标题时，名字那一行已经是那家，状态行只写文件夹。 */
export function idleWord(convView: ConversationView | null): string {
  if (convView === null) return '';
  const { agent, bot } = convView;
  if (convView.kind === 'side') return agent ? `旁聊 · ${folderName(agent.cwd)}` : bot ? `旁聊 · ${bot.name}` : '旁聊';
  if (agent) return convView.title === '' ? folderName(agent.cwd) : `${agent.label} · ${folderName(agent.cwd)}`;
  return bot ? AVATAR_STATUS.idle.text : '';
}
