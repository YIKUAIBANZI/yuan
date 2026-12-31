// 前台大脑的公共形状（ADR-053）。元持有上下文：每轮由 Yuan 拼好系统提示、历史和待处理消息交给大脑，
// 大脑只负责拿这些去说话、调元的工具，然后把发生的事按下面的事件报回来。
import type { Usage } from '@earendil-works/pi-ai';
import type { BrainAuthMethod, BrainView, BrainId, BrainTransport, Via } from '@yuan/shared';
import type { BrainImage } from '../attachments.ts';
import type { ToolResult } from '../turns.ts';
import type { YuanTool } from '../types.ts';
import type { QuotaReading } from '../../workers/quota.ts';

export type { BrainId };

/** 用不了时给界面的一句原因；command 是 Banz 照着敲就能修好的那条，login 是看板上点一下就能登，authMethods 是 ACP 握手报出的登录方式。
 * missing：这条连接本身起不来（没装、版本对不上），不是没登录；只有它会让 CLI 家退到 ACP。 */
export type Availability = { ok: true } | { ok: false; reason: string; command?: string; login?: true; authMethods?: BrainAuthMethod[]; missing?: true };

/** url 是官方授权页（Codex），看板在新标签打开；ACP authenticate 无 url，由 agent 自己跑登录流。done 是登完没有，失败时 error 给一句短话。 */
export type BrainLogin = { url?: string; done: Promise<boolean>; error?: () => string | undefined };

/** 只来自各家自己报的列表，界面不写死。hidden：上游标为隐藏的型号。 */
export type BrainModel = { id: string; label: string; efforts: string[]; defaultEffort?: string; hidden?: true };

/** id 是事件号，seq 是它的落盘序号；turnId 是这条属于这家自己答的哪一轮（别家答的不带）：元说的话、那一轮的工具回执、那一轮答过的来话。
 * CLI 会话靠 seq 和 turnId 知道自己看到哪了。images：主人这句话带的图。
 * did：元说这句话的那一轮做过什么，一行；只在从头喂新会话时带上。 */
export type BrainMessage = { id: string; role: 'user' | 'assistant'; text: string; at: number; seq: number; turnId?: string; images?: BrainImage[]; did?: string };

export type BrainEvent =
  | { type: 'message_start'; role: 'user' | 'assistant' }
  | { type: 'text'; delta: string }
  /** 在动但没出字（想、工具参数在流）：只用来续空闲计时。 */
  | { type: 'activity' }
  /** steerId：这条是插话，已经进了模型。 */
  | { type: 'message_end'; steerId?: string }
  | { type: 'tool_start'; id: string; name: string; args: unknown }
  | { type: 'tool_end'; id: string; name: string; result: ToolResult; isError: boolean };

/** 降级链只看这个分类决定换不换下一家。 */
export type BrainFailure = 'rate_limit' | 'auth' | 'spawn' | 'timeout' | 'other';

/** stable：人设、规矩、技能清单，主人不改就不变；memory、summary：记忆块和更早对话的摘要，很少变；
 * turn：任务行、等回话的事和现场，每轮都变；system：stable + memory + summary 拼好的整份，两轮之间不变才吃得到缓存。 */
export type BrainPrompt = { stable: string; memory: string; summary: string; turn: string; system: string; standing?: Standing[] };
/** 背景里隔几轮才变一次的一块。text 是它在 turn 里的原文；null 是这会儿没有。这一轮不给看的不列。 */
export type Standing = { name: string; text: string | null };

/** 预热要的：起哪个渠道的会话、用哪个模型档位、进程系统提示里的不变段、MCP 握手时报的工具。 */
export type BrainWarm = { channel: Via; model: string; effort?: string; stable: string; tools: YuanTool[] };

export type BrainTurnInput = {
  channel: Via;
  turnId: string;
  prompt: BrainPrompt;
  history: BrainMessage[];
  pending: BrainMessage[];
  /** 更早的原文超了上限没带上时的一句提示，放在历史最前面。 */
  historyNote?: string;
  /** 这家是顶替首选的：首选这一轮为什么没答（给主人看的名字+原因）。只有看不了图时拼进提示。 */
  standIn?: string;
  tools: YuanTool[];
  /** 返回拒绝理由就不执行；只有数据的轮只能查。 */
  blockTool: (name: string) => string | undefined;
  model: string;
  effort?: string;
  onEvent: (event: BrainEvent) => void;
};

/** CLI 自己要权限（跑命令、改文件）时问元；元出审批卡，超时按拒绝。 */
export type PermissionAsk = { brain: BrainId; channel: Via | (string & {}); turnId: string | null; tool: string; detail: string;
  /** 工人要的：哪张票。几件活同时跑，卡上得写明是哪件。 */
  ticketId?: string | undefined;
  /** 电脑操控这一步照着哪张截图点的，x、y 是要点的位置（百分比）。 */
  shot?: PermitShot | undefined;
  /** 卡上多一个「以后都不问」的钮，写这句；点了回 always。 */
  always?: string | undefined };
export type PermitShot = { data: string; x?: number; y?: number };
export type Approver = (ask: PermissionAsk, signal: AbortSignal) => Promise<{ allow: boolean; reason: string; always?: true }>;

export type BrainTurnResult = {
  status: 'finished' | 'error' | 'aborted';
  /** 这一轮新说的全部文字；ADR-012 拿它和流出去的 delta 对。 */
  text: string;
  /** 最后一条消息的文字，判 NO_REPLY。 */
  lastText: string;
  stopReason: string;
  usage: Usage;
  errorStatus: number | null;
  /** 平台报的原话，密钥已抹掉；CLI 的自己记进日志，不带。 */
  error?: string;
  retry: boolean;
  failure?: BrainFailure;
  /** CLI 这一轮里报过的额度百分比；按量计费的家没有。 */
  quota?: QuotaReading[];
  /** 这一轮模型被请求了几次、单次请求输入（未命中+缓存读+缓存写）最大多少；一次请求都没见到就不带。 */
  requests?: number;
  peakInput?: number;
};

export type BrainTurn = {
  steer(id: string, text: string, at: number, images?: BrainImage[]): void;
  abort(): void;
  done: Promise<BrainTurnResult>;
};

export interface BrainProvider {
  readonly id: BrainId;
  /** 装了没、登了没；只跑官方命令看它自己说，不读凭证文件。 */
  detect(): Promise<Availability>;
  /** 看板一键登录：Codex 走自己的 app-server，通用 ACP agent 走协议里的 authenticate。 */
  login?(methodId?: string): Promise<BrainLogin>;
  listModels(): Promise<BrainModel[]>;
  refreshModels?(): Promise<BrainModel[]>;
  /** 清空内存里的模型目录/握手缓存（重新扫描时调用）。 */
  clearCache?(): void;
  startTurn(input: BrainTurnInput): BrainTurn;
  /** 只有 CLI 家有：先把进程起好、握完手，不发用户消息；下一轮直接复用。 */
  warm?(w: BrainWarm): Promise<void>;
  close(): Promise<void>;
  health(): Promise<Availability>;
  /** 只有订阅 CLI 有：下一轮走原生流还是 ACP。 */
  transport?(): BrainTransport;
  /** 只有能按需读额度的那几家有。 */
  readQuota?(): Promise<QuotaReading[]>;
  /** ACP 协议通过 available_commands_update 报出的斜杠命令（不另起进程，返回最近缓存）。 */
  availableCommands?(): { name: string; description: string; hint?: string }[];
  /** 模型页那一行的版本和账号；问 CLI 自己，问不出的不给。 */
  about?(): Promise<BrainAbout>;
  /** 不挂元的工具、不进任何渠道会话的一次问答，后台活用。起不来、没正常收尾给 null。 */
  once?: ((input: BrainOnce) => Promise<{ text: string; usage: Usage } | null>) | undefined;
}
export type BrainOnce = { system: string; prompt: string; model: string; effort?: string; signal?: AbortSignal; timeoutMs: number };
export type BrainAbout = { codex?: BrainView['codex']; version?: string; account?: { name?: string; plan?: string } };

export const zeroUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0,
  cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } });
