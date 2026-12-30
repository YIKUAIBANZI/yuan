import type { BrainId, ModelApi } from './index.ts';
import type { Via } from './channels.ts';

/** 一家大脑在看板上的样子。模型和档位只来自它自己报的列表。 */
/** 本机 agent 的两条连接：native 是它自己的流式接口，acp 是 ACP（它自带的，或随元带的适配器）。 */
export type BrainTransport = 'native' | 'acp';
/** 主人给一家 agent 选的连接方式；auto 是原生能用就用、起不来退 ACP。 */
export type LinkMode = 'auto' | BrainTransport;
/** 还没连上、能连的：本机扫到的 agent，和被断开的配置文件那家。via 是连上以后走的方式（给界面的词）；没有 via 的接不了，why 说为什么。 */
export type FoundAgent = { id: BrainId; label: string; via?: string; why?: string; icon?: string };
/** 自定义模型能选的接口格式。suffix：没开「完整 URL」时 core 补到地址后面的那段；example：地址框的占位。 */
export type ApiFormat = { id: ModelApi; label: string; suffix: string; example: string };
/** 「添加 API 模型」的一条预置：选了就填好接口格式和地址，models 是这家当下的型号（新的在前）。 */
export type ModelPreset = { id: string; label: string; icon?: string; api: ModelApi; url: string; models: { id: string; label: string }[] };
/** 主人在看板加的模型。label 空着就显示 model。 */
export type CustomModel = { api: ModelApi; url: string; full_url: boolean; model: string; label: string; max_tokens: number };
/** POST /api/brain/models、PUT /api/brain/models/:id 的请求体。key 只进不出；改的时候留空是不换。 */
export type CustomModelInput = CustomModel & { key: string };
/** 一家的一个型号。off：主人关掉的，胶囊里不出现、挑不了；starred：常用，胶囊里排在前面；hidden：上游标为隐藏的型号（默认关闭并折叠）。先后就是数组的先后（主人拖过的在前）。 */
export type BrainModelView = { id: string; label: string; efforts: string[]; defaultEffort?: string; off?: true; starred?: true; hidden?: true };
/** PUT /api/brain/:id/models 的请求体：这家型号的三样偏好，整份换。order 里没有的型号排在后面，按它自己报的先后。 */
export type BrainModelPrefs = { off: string[]; starred: string[]; order: string[] };
/** ACP 握手报出的登录方式：agent 由 core 调 authenticate，terminal 是带外终端登录命令。 */
export type BrainAuthMethod = { id: string; name: string; description?: string; type: 'agent' | 'terminal'; command?: string };
export type BrainView = {
  id: BrainId;
  kind: 'cli' | 'api';
  /** 页上显示的名字：主人改过就是改的那个。 */
  label: string;
  /** 本机 agent 才有：它本来的名字（显示名清空就回到它）。 */
  name?: string;
  /** 主人停用的：留在页上，不当大脑、不当工人、胶囊里不出现。 */
  off?: true;
  /** 图标地址（ACP 登记处的单色 SVG）；没有的画名字头一个字。 */
  icon?: string;
  /** 它自己报的版本号。 */
  version?: string;
  /** null 表示没找到，找到但读不出版本会明确标注。 */
  codex?: { source: 'bundled' | 'local'; bundled: string | null; local: string | null; command: string; verify: string };
  /** 登着的账号和订阅，它自己报了才有。 */
  account?: { name?: string; plan?: string };
  /** 本机 agent 才有：起它的可执行文件和参数。 */
  runtime?: { command: string; args: string[] };
  /** 主人填命令加的才有：那条命令原样（能改）。 */
  agent?: { command: string };
  /** 从 ACP 登记处加的才有：钉着的版本；登记处有更新的才有 latest。 */
  registry?: { id: string; version: string; latest?: string };
  /** 本机 agent 现在走哪条连接；用不了的没有。label 是给界面的词。 */
  connection?: { transport: BrainTransport; label: string };
  /** 两条连接都有的 agent 才有：主人选的连接方式和能选的几样。 */
  link?: { mode: LinkMode; options: { id: LinkMode; label: string }[] };
  /** 主人在看板加的才有；配置文件里那家没有。密钥不回。 */
  custom?: CustomModel;
  /** 用不了：装没装、登没登。command 是照着敲就能修好的那条；login 表示看板上点一下就能登；auth_methods 是 ACP 握手报出的登录方式。 */
  unavailable?: { reason: string; command?: string; login?: true; auth_methods?: BrainAuthMethod[] };
  /** 降级链里暂时倒下（限流、登录失效…），探活好了自己回来。 */
  down?: string;
  models: BrainModelView[];
  /** 这家默认用的模型和档位（它当工人、当大脑都用）：记过的，没记过就是它报的第一个。用不了的没有。 */
  pick?: BrainPick;
  /** 这家当大脑时专门挑的；没挑过就没有，当大脑也用 pick。 */
  brain_pick?: BrainPick;
};
export type BrainPick = { model: string; effort: string | null };
/** 判断意图用的 Jev。密钥不回，只说存没存。 */
export type IntentView = { model: string; base_url: string; has_key: boolean };
/** PUT /api/brain/intent 的请求体。key 只进不出；留空是不换。 */
export type IntentInput = { model: string; base_url: string; key: string };
/** 后台几件事各用谁。 */
export type BackgroundView = {
  /** 没接是 null。 */
  intent: IntentView | null;
  /** 意图表单里地址框的默认值。 */
  intent_url: string;
  /** 整理记忆（夜里消化那几件）用哪个。options：已连接里走 API 的那几个，加上能一次问答的订阅 CLI；value 是现在用的，一个都没有时是 null。
   * pick：value 是订阅 CLI 时它实际用的型号和档位，别的是 null。 */
  consolidate: { value: BrainId | null; options: { id: BrainId; label: string }[]; pick: BrainPick | null };
  /** 系统回复（被打断、停了一轮、审批回执、非终态汇报等）用哪个模型说出口。
   * custom 为 false 时默认跟当前大脑模型的最低思考档走；value 和 pick 是当前实际生效的提供方与型号档位。 */
  notice: { custom: boolean; value: BrainId | null; options: { id: BrainId; label: string }[]; pick: BrainPick | null };
};
export type BrainPermitView = { id: string; short_code: string; brain: BrainId; channel: Via; verb: string; detail: string; created_at: string;
  /** 工人要的才有：是哪个任务。前台自己要的不带。 */
  task?: { id: string; title: string };
  /** 有截图（GET /api/brain/permits/:id/shot）；x、y 是要点的位置，占宽高的百分比。 */
  shot?: { x?: number; y?: number };
  /** 多给一个「以后都不问」的钮，写这句；POST …/permits/:id/always。 */
  always?: string };
export type BrainSwitchView = { at: string; channel: Via; from: BrainId; to: BrainId; reason: string };
export type BrainResponse = {
  brains: BrainView[];
  /** 模型页上连着的各家的先后（含停用的）；工人表也按它排。 */
  order: BrainId[];
  /** 当大脑的几家和先后，所有渠道共用：第一家是前台，接不上换下一家。只含连着、没停用的；可以是空的。 */
  chain: BrainId[];
  switches: BrainSwitchView[];
  permits: BrainPermitView[];
  /** 还没连上、能连的。 */
  found: FoundAgent[];
  /** 各家的状态是什么时候问的。 */
  checked_at: string;
  background: BackgroundView;
  /** 「添加模型」表单的选项和默认值。 */
  formats: ApiFormat[];
  presets: ModelPreset[];
  max_tokens: number;
};
/** 加、改自定义模型失败：400 是填的不对，422 是连通性测试没过；error 是给主人看的那句。 */
export type BrainModelError = { error: string };
/** POST /api/brain/:id/login：Codex 给授权页地址；ACP authenticate 无地址，短时间收尾回 ok，等浏览器授权回 pending。 */
export type BrainLoginResponse = { url?: string; pending?: true; ok?: true };
export type BrainStreamEvent = { type: 'brain.changed'; data: Record<string, never> };
/** POST /api/brain/agents、PUT /api/brain/agents/:id 的请求体：主人填的一条本机 ACP 命令。 */
export type AgentInput = { label: string; command: string };
/** ACP 登记处里的一家。state：added 已经在页上，ready 现在就能加，missing 本机没装、登记处也没给能现跑的包。via 是 ready 的怎么起（给界面的词：npx、uvx、本机、下载）。 */
export type RegistryAgent = { id: string; name: string; version: string; description: string; icon?: string; link?: string; state: 'added' | 'ready' | 'missing'; via?: string };
/** GET /api/brain/registry。error：登记处拉不到时的那句。 */
export type RegistryResponse = { agents: RegistryAgent[]; error?: string };
