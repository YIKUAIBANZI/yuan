import type { TextName } from '@yuan/shared';
import { MAIN_CONV, TEXT_NAMES } from '@yuan/shared';
import { readLocal } from './ui-state.ts';
import type { ProfilePage } from './agent-pane.tsx';
import type { TaskTab } from './tasks-pane.tsx';

export const ROUTE_KEY = 'yuan.route';
export const PANELS = ['tasks', 'profile'] as const;
export type Panel = (typeof PANELS)[number];
export type ProfileTab = 'runs' | 'config';
export const PROFILE_TABS = [['runs', '活动'], ['config', '配置']] as const;
export const PROFILE_TAB_KEY = 'yuan.profile-tab';
export const TABS = [['today', '今天'], ['all', '全部'], ['cron', '定时']] as const;
const PROFILE_PAGES = ['memory', 'intro', 'look'] as const;
/** bot 资料推进去的几页，带着是哪个 bot。 */
export const BOT_PAGES = ['bot-role', 'bot-skills', 'bot-mcp', 'bot-worker', 'bot-model', 'bot-folder', 'bot-pulse', 'bot-schedules', 'bot-look'] as const;
export type BotPage = (typeof BOT_PAGES)[number];
/** 记忆里能手改的两份。 */
export type MemFileName = 'profile.md' | 'preferences.md';
/** 右栏里推进去的一页。一层层叠着，返回就退一层。 */
export type Page = { kind: 'task' | 'inbox' | 'schedule' | 'forget' | 'file' | 'plan' | 'notebook' | 'run'; id: string } | { kind: 'text'; name: TextName } | { kind: ProfilePage } | { kind: 'pulse' } | { kind: BotPage; id: string };
export type Route = { panel: Panel; tab: TaskTab; stack: Page[] };
export const pageKey = (p: Page) => 'id' in p ? `${p.kind}:${p.id}` : 'name' in p ? `${p.kind}:${p.name}` : p.kind;
const has = (list: readonly string[], v: unknown) => typeof v === 'string' && list.includes(v);
export const isBotPage = (p: Page): p is { kind: BotPage; id: string } => has(BOT_PAGES, p.kind);
const isPage = (p: unknown): p is Page => typeof p === 'object' && p !== null && 'kind' in p && (
  (has(['task', 'inbox', 'schedule', 'forget', 'file', 'plan', 'notebook', 'run', ...BOT_PAGES], p.kind) && 'id' in p && typeof p.id === 'string')
  || (p.kind === 'text' && 'name' in p && has(TEXT_NAMES, p.name))
  || has([...PROFILE_PAGES, 'pulse'], p.kind));
export const isRoute = (v: unknown): v is Route => typeof v === 'object' && v !== null && 'panel' in v && has(PANELS, v.panel)
  && 'tab' in v && has(TABS.map(([key]) => key), v.tab) && 'stack' in v && Array.isArray(v.stack) && v.stack.every(isPage);
export const PANEL_TITLES: Record<Panel, string> = { tasks: '任务', profile: '资料' };

/** 详情页是从列表里哪一行进来的：退回去时焦点还给它。 */
export function rowOf(page: Page): string {
  switch (page.kind) {
    case 'notebook': return `[data-row-note="${page.id.split(':')[0]}"]`;
    case 'task': return `[data-row-task="${page.id}"]`;
    case 'plan': return `[data-row-plan="${page.id}"]`;
    case 'schedule': return `[data-schedule="${page.id}"]`;
    case 'pulse': return '[data-pulse]';
    case 'forget': return `[data-forget="${page.id}"]`;
    case 'text': return `[data-text="${page.name}"]`;
    case 'inbox': return `[data-row-inbox="${page.id}"]`;
    case 'run': return `[data-row-run="${page.id}"]`;
    case 'file': return `[data-row-file="${page.id}"]`;
    case 'bot-look': return '[data-page="look"]';
    // 资料那边是一张卡，任务面板那边是总览里这个 bot 的一行。
    case 'bot-pulse':
    case 'bot-schedules': return `[data-page="${page.kind}"], [data-bot-row="${page.id}"]`;
    default: return `[data-page="${page.kind}"]`;
  }
}

/** 资料页停在哪一格，元和每个 bot 共用。 */
export const readProfileTab = () => readLocal(PROFILE_TAB_KEY, 'runs', (v): v is ProfileTab => has(PROFILE_TABS.map(([key]) => key), v));

/** 当前对话：左栏里一行的 id，元的主线是 MAIN_CONV。 */
export type Conversation = string;
export const CONV_KEY = 'yuan.conv';
/** 以前存的是 'yuan' 或 { worker }，都当回到元。 */
export const readConv = (): Conversation => readLocal(CONV_KEY, MAIN_CONV, (v): v is string => typeof v === 'string' && v !== 'yuan' && v !== '');
