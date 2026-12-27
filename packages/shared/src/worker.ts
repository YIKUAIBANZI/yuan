export type WorkerResult = { stopReason: string; lastMessage: string; rawLastMessage?: string; hasUnmarkedQuestion?: boolean };
export type WorkerQuota = { raw: string; reset_text: string | null; message: string };
export type WorkerHandle = { pid: number; command: string; result: Promise<WorkerResult>; cancel: () => Promise<void>; kill: () => Promise<void> };
// 工人适配器种类。
// yuan-agent：元自带的子 agent，用主人的 API 模型跑，不走订阅 CLI。
// acp：模型页连上的别家 agent（Hermes、Gemini CLI…），用它自带的 ACP 模式；是哪一家看工人表里的 agent。
export type WorkerAdapterKind = 'claude-agent-acp' | 'codex-acp' | 'yuan-agent' | 'acp';
/** 工人的工具档：blank 是固定九样、不读任何设置；native 多读主人的 Claude Code 全局设置（规则、技能、插件），多子 agent 和技能两样工具。只有 Claude Code 工人有。 */
export type WorkerProfile = 'blank' | 'native';
export type WorkerStart = { adapter?: WorkerAdapterKind; profile?: 'native'; onProcessGroup?: (pgid: number) => void; /** 不给就是 open 档：不进沙盒。 */ sandbox?: unknown; env: Record<string,string>; cwd: string; model?: string | null; /** 派工点名的档位；不给就是各家默认。 */ effort?: string | null; executable: string; /** acp 工人是模型页里哪一家（目录里的 id）。 */ agent?: string; prompt: string; /** 没接上旧会话、新开时发的那句（直连对话带「元在场」和最近几轮）；不给就发 prompt。 */ freshPrompt?: string; externalId?: string; tools?: { socket: string; token: string }; onSession: (id: string) => void; onSpawn: (pid: number, command: string) => void; onEvent: (kind: string, payload: unknown) => void; onPermission: (request: unknown, initialized: boolean) => PermissionReply | Promise<PermissionReply> };
/** 工人清单：模型页连着、没停用的提供方，按模型页的先后。 */
export type WorkersResponse = { workers: WorkerView[] };
export interface WorkerAdapter { start(input: WorkerStart): Promise<WorkerHandle> }

export type PermissionReply = { allow: boolean; reason: string; cancelled?: boolean };
/** 工人清单的一行。叫法、状态词都由 core 给，前端不自己编。 */
export type WorkerView = {
  name: string;
  /** 哪家：Claude Code、Codex、模型页接的第三方 agent、子 agent（元自带的，用一个 API 模型）。 */
  family: string;
  /** ok 为假时派不了活；word 是给主人看的状态词（可用、没装、没登录、没有可用的模型、额度用完到几点）。 */
  status: { ok: boolean; word: string };
  /** 现在用的模型（模型页给这家挑的默认）；跟账号默认时为 null。 */
  model: string | null;
  /** 给元看的一句「擅长什么」：core 按哪家、什么模型给的。 */
  note: string;
  /** 此刻在它手上跑着的任务数。 */
  running: number;
};
