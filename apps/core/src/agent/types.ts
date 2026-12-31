// 元这一层的公共形状。M1-loop、M1-tools、M2、M3 都从这里 import；改动由主会话做。
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AgentFile, AgentStatus, BotProposal, RoutineProposal, SkillCard, Via } from '@yuan/shared';
import type { PermissionPolicy } from '@yuan/shared';
import type { Config } from '../config.ts';
import type { RunSecurity } from '../secrets.ts';
import type { Approver } from './brain/types.ts';

/** 一轮的现场。signal 是这一轮的停止信号：停、或 core 关闭时 abort。conv 是哪条对话的一轮，主线不带。
 *  who：这一轮在替谁干活，占着浏览器、电脑操控时报给别人听；of 认是不是同一件（票，或对话），name 是名字。 */
export type TurnCtx = { turnId: string; threadId: string; via: Via; signal: AbortSignal; conv?: string; who: { of: string; name: string } };

/** 元的手能碰哪里。都是 realpath；denyRead 优先于 read。 */
export type Hands = { /** 命令在哪跑、相对路径从哪算。 */ workspace: string; read: string[]; write: string[]; denyRead: string[]; home: string };

/** repeatable：上次做没做成不知道时，能不能放心再跑一遍（只读）；false 是可能往外发。不给就按内置那几样认。 */
export type YuanTool = AgentTool<object, unknown> & { repeatable?(args: unknown): boolean };

/** 工具在动手之前就拒了：参数不对、没点头、策略不让。只有确实什么都没做才抛它；做到一半报的错、说不准做没做成的抛普通错误，之后不会自动重做。 */
export class NotRun extends Error {}

export type ToolEnv = {
  dataDir: string;
  config: Config;
  hands: Hands;
  /** workers.sandbox：关着时元的手不进沙盒，读写只看黑名单。 */
  sandbox: boolean;
  /** 统一执行权限策略（PDP 真相源）。 */
  policy?: PermissionPolicy;
  /** 前台审批回调（命中 ask 类命令时弹 [拒]/[批] 卡）。 */
  approve?: Approver;
  turn: TurnCtx;
  /** 已经过白名单的环境，给子进程用；不含模型 key 和渠道凭据。 */
  env: NodeJS.ProcessEnv;
  runSecurity?: RunSecurity;
  /** 这一轮 Banz 最后说的那句原话，给需要对照的工具读。 */
  readonly banzText?: string;
  /** 这一轮里主人亲口说的那几条话的事件号（定时来话不算）；要拿他的话当出处的工具读。 */
  readonly chatIds?: string[];
  /** asked 是不是主人在这件事里亲口说过的话（见 policy/asked.ts）；没接账本的场合当没说。 */
  ownerAsked?(asked: string): boolean;
  /** 把一个文件挂到这一轮：生成文件卡，并随回复发到渠道。 */
  attach(path: string): AgentFile;
  /** 这一轮装不装这台外部服务；不给就全装。 */
  mcp?(server: string): boolean;
  /** bot 那几轮（含它下面的旁聊）是哪个 bot；conv 是它自己那条对话。元那几轮不给。 */
  bot?: { id: string; name: string; conv: string };
  /** 这一轮建了一个 bot：回复上带它的链接。 */
  madeBot?(bot: { id: string; name: string; conv: string }): void;
  /** 这一轮提议了一个 bot：回复下面带它的卡。 */
  proposedBot?(proposal: BotProposal): void;
  /** 这一轮 bot 提议了一条定时：回复下面带它的卡。 */
  proposedRoutine?(proposal: RoutineProposal): void;
  /** 这一轮照别人写的存了个技能：回复下面带它的卡。 */
  proposedSkill?(card: SkillCard): void;
  /** 要主人自己动手传文件：ask 是给他的那句话，回话里没写全 paths 就由 core 补在末尾。 */
  handedOver?(handover: { ask: string; paths: string[] }): void;
  /** 这一轮开了一条旁聊：回复上带它，看板据此切过去。 */
  openedSide?(side: { conv: string; title: string }): void;
};

/** 每次 attempt 调一次，所以工具拿到的 turn.signal 总是当前这一轮的。 */
export type ToolFactory = (env: ToolEnv) => YuanTool[];

/** 一轮怎么结束的。replied 说了话；silent 是 NO_REPLY 或只有数据没话说。 */
export type TurnOutcome = 'replied' | 'silent' | 'failed' | 'stopped' | 'interrupted';

/** 这一轮由什么起的：chat 是主人的话，schedule 是定时，plan 是清单一步做完叫醒，data 是只有任务回报，assign 是元交给 bot 的活（或元对它提问的回答），opener 是 bot 刚到岗先开口。 */
export type TurnSource = 'chat' | 'schedule' | 'plan' | 'data' | 'assign' | 'opener';

export type TurnEnd = {
  turnId: string;
  source: TurnSource;
  /** 回复发往的渠道（主动轮是 lastVia）。 */
  via: Via;
  outcome: TurnOutcome;
  /** schedule 轮的日程名；别的轮为 null。 */
  scheduleName: string | null;
  /** 这一轮消费掉的 inbound id，M3 用它把一次定时运行和这一轮对上。 */
  inboundIds: string[];
  /** 说出去的话；silent、failed 时为 null。 */
  text: string | null;
};

/** M2、M3、http 只经这个口子碰元。 */
export interface YuanApi {
  kick(): void;
  /** 跑着就 abort 并等这一轮真结束，返回 'stopped'；空闲返回 'idle'。 */
  stop(via: Via): Promise<'stopped' | 'idle'>;
  /** 一轮开始时回调（发送器用它开打字中）。 */
  onTurnStart(cb: (t: { turnId: string; source: TurnSource; via: Via; inboundIds: string[] }) => void): void;
  onTurnEnd(cb: (end: TurnEnd) => void): void;
  agentStatus(): AgentStatus;
  refreshStatus(): void;
  recoverInterrupted(): Promise<void>;
  /** 用「系统回复」模型把系统事实改写成元的话；调不通退回 fallback。 */
  voice?(o: { prompt: string; fallback: string; mustKeep?: string[]; turnId?: string | null; episodeId?: string | null }): Promise<string>;
}
