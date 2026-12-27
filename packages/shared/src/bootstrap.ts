import type { AgentStatus, SkillsResponse } from './agent.ts';
import type { BotsResponse } from './bots.ts';
import type { BrainResponse } from './brain.ts';
import type { ChannelsResponse } from './channels.ts';
import type { CommandsResponse } from './commands.ts';
import { MAIN_CONV } from './conversations.ts';
import type { ConversationsResponse } from './conversations.ts';
import type { ForgetPreview } from './forget.ts';
import type { InboxResponse } from './ledger.ts';
import type { MessagesResponse, MetaResponse, TasksResponse, ThreadsResponse } from './index.ts';
import type { PulseView } from './pulse.ts';
import type { ActionReceiptView } from './receipts.ts';
import type { SchedulesResponse } from './schedules.ts';
import type { SettingChangesResponse } from './settings.ts';
import type { SuggestionsResponse } from './suggestions.ts';
import type { PanelSnapshot } from './task-panel.ts';
import type { WorkersResponse } from './worker.ts';

/** GET /api/bootstrap?conv=…：首屏要的几份一次给齐，每一份就是对应接口的响应。读不成的那份不带。 */
export type BootstrapResponse = Partial<{
  meta: MetaResponse; messages: MessagesResponse; agent: AgentStatus; tasks: TasksResponse; task_panel: PanelSnapshot; inbox: InboxResponse;
  threads: ThreadsResponse; forgets: { proposals: ForgetPreview[] }; receipts: { receipts: Record<string, ActionReceiptView[]> }; changes: SettingChangesResponse;
  brain: BrainResponse; workers: WorkersResponse; conversations: ConversationsResponse; bots: BotsResponse; channels: ChannelsResponse;
  schedules: SchedulesResponse; pulse: PulseView; suggestions: SuggestionsResponse; skills: SkillsResponse; commands: CommandsResponse;
}>;

/** 每一份对应的接口地址：core 照着读，看板照着认。只有消息和补全按对话分。 */
export function bootstrapPaths(conv: string): Record<keyof BootstrapResponse, string> {
  const of = conv === MAIN_CONV ? '' : `?conv=${encodeURIComponent(conv)}`;
  return {
    meta: '/api/meta', messages: `/api/messages${of}`, agent: '/api/agent/status', tasks: '/api/tasks', task_panel: '/api/task-panel', inbox: '/api/inbox',
    threads: '/api/threads', forgets: '/api/memory/forget/proposals', receipts: '/api/receipts?thread_id=thr-main', changes: '/api/settings/changes',
    brain: '/api/brain', workers: '/api/workers', conversations: '/api/conversations', bots: '/api/bots', channels: '/api/channels',
    schedules: '/api/schedules', pulse: '/api/pulse', suggestions: '/api/suggestions', skills: '/api/skills', commands: `/api/commands${of}`,
  };
}

/** GET /api/bootstrap?lean=1：手机首屏只要这几份；任务只带最近收尾的几件，不带事件明细（用久了那一项就占九成）。 */
export const LEAN_PARTS = ['meta', 'messages', 'agent', 'tasks', 'inbox', 'conversations', 'bots', 'channels', 'schedules', 'brain'] as const satisfies readonly (keyof BootstrapResponse)[];
export const LEAN_ENDED = 10;
