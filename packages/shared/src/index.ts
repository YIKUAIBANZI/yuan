import type { TicketStatus } from './ledger.ts';
export * from './notice.ts';
export * from './task-grant.ts';
export * from './speech.ts';
export const MODEL_APIS = ['openai-completions', 'anthropic-messages'] as const;
export type ModelApi = (typeof MODEL_APIS)[number];

/** 一条消息、一句补充、一个回答的字数上限；core 的接口和看板的输入框共用。 */
export const MAX_TEXT_LENGTH = 20000;

export const REPORT_MODES = ['phase', 'mute', 'all_done'] as const;
export type ReportMode = (typeof REPORT_MODES)[number];
/** 三种汇报方式在界面、命令和元的话里都叫这个名字。 */
export const REPORT_MODE_LABELS: Record<ReportMode, string> = { phase: '做完一步就说', mute: '卡住或做完才说', all_done: '全部做完才说' };

export type EventBase = {
  event_id: string;
  device_id: string;
  device_seq: number;
  occurred_at: string;
  recorded_at: string;
  thread_id: string;
  channel?: string;
  /** 哪条对话的（见 conversations.ts）；不带就是元的主线。 */
  conv?: string;
  parent_event_id: string | null;
  text: string;
};
export type UserMessage = EventBase & { type: 'user_message'; actor: 'banz';
  /** 这句带的文件（GET /api/messages 才带）；带了的话 text 里那几行「[收到文件] 路径」已经去掉。 */
  attachments?: import('./attachments.ts').InboundFile[];
  /** 这句指的本机文件夹（GET /api/messages 才带）；带了的话 text 里那几行「[收到文件夹] 路径」已经去掉。 */
  folders?: import('./attachments.ts').FolderRef[];
  /** 看板发这句时自己给的号（GET /api/messages 才带，只有看板发的有）：响应丢了时看板凭它认出这句已经落盘。 */
  client_id?: string;
  /** 平台消息号（看板的是它自己给的号）。和话写在同一行里：账本没来得及记时，重启照流水补，重推照样认得出。 */
  platform_msg_id?: string;
  /** text 末尾有几行是「[收到文件夹] 路径」；没有这一项的是老记录，按行首认。 */
  folder_lines?: number;
  /** 这句是回复哪一句的（那句的 event_id）：看板发的时候带，引的原话已经以「> 」行写在 text 里，这里只是指回去的路。 */
  reply_to?: string;
  /** 这句是在右栏某件事的详情页底下说的：text 开头照样带 aboutPrefix 给元看（GET /api/messages 回来时已经去掉），看板在气泡上面挂一条，点了回到那件事。 */
  about?: MessageAbout;
  /** 这句附带的结构化命令 / 技能 / 指派实体（可选）。 */
  entities?: import('./commands.ts').MessageEntity[];
};
export const ABOUT_KINDS = ['task', 'file', 'schedule', 'pulse', 'plan'] as const;
export type MessageAbout = { kind: (typeof ABOUT_KINDS)[number]; id: string; title: string };
/** 给元看的那句开头：说的是哪件事，免得元猜。 */
export function aboutPrefix(about: MessageAbout): string {
  return `关于${about.kind === 'schedule' ? '日程' : about.kind === 'plan' ? '清单' : ''}「${about.title}」：`;
}
/** 去掉开头那句「关于…：」，剩主人自己说的；引用从新一行起时连那个换行一起去掉。 */
export function withoutAbout(text: string, about: MessageAbout | undefined): string {
  const prefix = about ? aboutPrefix(about) : '';
  return prefix !== '' && text.startsWith(prefix) ? text.slice(prefix.length).replace(/^\n/, '') : text;
}
export type AssistantMessage = EventBase & {
  type: 'assistant_message'; actor: 'yuan'; turn_id: string; inbound_ids: string[];
  /** 元主动说的（定时、汇报、被打断），不是回某一句。 */
  proactive?: true;
  /** 最后实际发去的渠道（换过渠道就是换后的那个）。 */
  via?: import('./channels.ts').Via;
  /** 首选大脑倒下、由降级链里别家回的；界面在这句旁边标一下。 */
  brain?: BrainId;
  /** 这句属于哪件事（GET /api/messages 才带）；看板按它报看过的字数。 */
  episode_id?: string | null;
  /** 主人在这句上点的 👍 / 👎（GET /api/messages 才带）。 */
  feedback?: Rating;
  /** 主人点在这句上的表情（GET /api/messages 才带，没有就不带）：这一轮的 👍 / 👎 在前，别的按点的先后。 */
  reactions?: string[];
  /** 这句是汇报、而且报了任务做完时，那几张票和它们现在验收到哪（GET /api/messages 才带）；看板在汇报下面给等验收的挂「验收」「质疑」。 */
  report_tickets?: ReportTicket[];
  /**
   * 这句是任务没结束时的中途汇报，说到哪几张票、说的是哪一种（GET /api/messages 才带）。看板靠它决定留气泡还是折起来：
   * progress 做完一步，票没结束且是说到它的最后一条才留；waiting 在等主人，票还在等且是最后一条才留；choice 工人先做了再说一声，留到票结束。
   */
  report_about?: ReportAbout[];
  /** 这条不是话，是点在主人某句上的表情：text 就是那个表情，值是那句的 event_id。 */
  reaction_to?: string;
  /**
   * 这一轮中途主人插过话：text 按 at 切开，at 之前（接着上一个 at）的那段摆在主人那句 before 的上面，最后一个 at 之后的留在这条自己的位置。
   * at 升序，指向一条消息的开头（前面的空行归上一段）；最后一项可以等于 text 的长度：说完之后主人才插话、后面没再说字，整段都在那句上面。没被插过话就不带。
   */
  splits?: ReplySplit[];
  /** 旁聊收起时带回父对话的那句结论：从哪条旁聊来的。 */
  side?: { conv: string; title: string; /** 那条旁聊是任务栏里添加的任务。 */ task?: true };
  /** 元在这一句里应主人的话建了一个 bot：看板在话下面画一行，点了切到它的对话。 */
  bot?: { id: string; name: string; conv: string };
  /** 元在这一句里应主人的话开了一条旁聊：看板在话下面画一行，这句刚到、主人正看着这条对话时直接切过去。 */
  opened?: { conv: string; title: string };
  /** 元这句话里提议设一个 bot：看板在话下面画一张卡，主人点「创建」才建。 */
  bot_proposal?: import('./bots.ts').BotProposal;
  /** bot 在这句话里提议一条定时，或者这句是那条定时先跑的一次：看板在话下面画卡，同一条只画在最后一句下面。 */
  routine_proposal?: import('./bots.ts').RoutineProposal;
  /** 元在这句话里照别人写的存了个技能：看板在话下面画一张卡，主人点「学」才生效。 */
  skill_card?: import('./agent.ts').SkillCard;
};
export type ReplySplit = { at: number; before: string };
export type Rating = 'praise' | 'reject';
export type ReportAbout = { id: string; kind: 'progress' | 'waiting' | 'choice' };
export type ReportTicket = { id: string; title: string; state: 'awaiting' | 'accepted' | 'other' | /** 活交了，停在核实，等主人收不收。 */ 'doubt'; /** 最能说明结果的那张图；一条汇报最多一张票带。 */ cover?: Pick<import('./agent.ts').AgentFile, 'id' | 'name' | 'size' | 'width' | 'height'> };
/** 一家大脑的名字：本机 agent 清单里的 id（claude、codex、pi、hermes…）、配置文件里那家 API（deepseek）、主人在看板加的模型（api-*）。 */
export type BrainId = string;
export type ToolSummary = EventBase & { type: 'tool_summary'; actor: 'yuan'; turn_id: string; op_id: string };
/** handoff：元交给 bot 的票或回答（只有这种 task_event 会随 /api/messages 给看板）。 */
export type TaskEvent = EventBase & { type: 'task_event'; actor: 'worker'; ticket_id: string; handoff?: import('./bots.ts').Handoff };
export type ArchiveEvent = UserMessage | AssistantMessage | ToolSummary | TaskEvent;
/** conv：哪条对话的（见 conversations.ts）；不带就是元的主线。下面几个事件同理。 */
/**
 * before：这一片起了新的一段——主人中途插了话（event_id 是 before 的那句），之前出过的字摆在那句上面，从这一片起的摆在下面。
 * 带 before 的这一片开头是段间的空行，offset 照旧连续。
 */
export type ChatDelta = { turn_id: string; offset: number; text: string; conv?: string; before?: string };
/** ok 为假时 text 是失败的那句话，hint 是接下来怎么办（消息丢没丢、要不要重启），command 是要在终端里跑的那条命令。 */
export type ChatDone = { turn_id: string; event_id: string | null; text: string; ok: boolean; conv?: string; thread_id?: string; hint?: string; command?: string; reaction_to?: string;
  /** 点了停、已经停下：没有话，「停了」随后另发一条。 */
  stopped?: true;
  /** 接下来要主人去设置的哪一页：模型，或用量里的上限。 */
  action?: FailureAction };
export type FailureAction = 'models' | 'usage';
/** 没进看板时能问到的唯一一样东西：把看板打开的那条命令。 */
export type PairInfo = { open: string };
export type ChatEvent = { type: 'chat.delta'; data: ChatDelta } | { type: 'chat.done'; data: ChatDone };
/** 忘掉的预览多了、或忘掉执行了：看板重读预览、任务和线索。 */
export type ForgetStreamEvent = { type: 'forgets.changed'; data: Record<string, never> };
export type CoreEvent = ForgetStreamEvent | import('./task-panel.ts').PanelStreamEvent | ChatEvent | import('./settings.ts').SettingsStreamEvent | import('./ledger.ts').TaskStreamEvent | import('./ledger.ts').InboxStreamEvent | import('./agent.ts').AgentStreamEvent | import('./channels.ts').ChannelStreamEvent | import('./channels.ts').ChatSysEvent | import('./schedules.ts').ScheduleStreamEvent | import('./brain.ts').BrainStreamEvent | import('./conversations.ts').ConversationStreamEvent | import('./bots.ts').BotStreamEvent | import('./suggestions.ts').SuggestionStreamEvent | import('./pulse.ts').PulseStreamEvent | import('./intro.ts').IntroStreamEvent | import('./activities.ts').ActivityStreamEvent;
export type StreamEvent = CoreEvent & { id: string };
export type ReplyNote =
  | { kind: 'unknown_ticket'; ticket_ref: string; text: string }
  | { kind: 'dispatch_receipt'; ticket_id: string; status_text: string; ticket_status: TicketStatus };
/** GET /api/messages/search?q=…&limit=20：聊过的话，新的在前。 */
export type MessageSearchResponse = { hits: { event_id: string; conv: string; conv_title: string; actor: string; at: string; snippet: string }[] };
/** 不带游标读消息给最近这么多条。 */
export const RECENT_MESSAGES = 20;
export type MessagesResponse = {
  notes: Record<string, ReplyNote[]>;
  messages: ArchiveEvent[];
  pending: string[];
  status: 'idle' | 'running' | 'failed';
  failure_text?: string;
  /** 失败之后怎么办的那句话，和 failure_text 一起给。 */
  failure_hint?: string;
  /** 照着那句话要在终端里跑的命令；只有部分失败有。 */
  failure_command?: string;
  failure_action?: FailureAction;
  /**
   * 翻页：不带参数是最近一段；`before=<device_seq>` 更早的一页，`after=<device_seq>` 更晚的一页，
   * `around=<event_id>` 以那条为中心的一页，都可带 `limit`（默认 50，最多 200）。
   * older / newer 说这一页之前、之后还有没有；没给就是没有。
   */
  older?: boolean;
  newer?: boolean;
  /** 按 turn_id 分组：返回的 assistant 消息所在的轮，加上正在跑的那一轮。 */
  steps?: Record<string, import('./agent.ts').AgentStep[]>;
  files?: Record<string, import('./agent.ts').AgentFile[]>;
  /** 灰字：换渠道、没发出去、渠道断开和连上。 */
  sys?: import('./channels.ts').ChatSysLine[];
};
/** 停：stopped 是真停下了一轮；idle 是本来就没在跑（话由调用方写）。 */
export type AgentStopResponse = { result: 'stopped' | 'idle'; tasks_running: number };
export type RecordedResponse = { event_id: string; status: 'recorded' };
/** 第一次用的五步：怎么称呼、挑大脑、挑工人、沙盒和每月上限、派第一件活。 */
export type WelcomeStep = 'name' | 'brain' | 'workers' | 'limits' | 'job';
/** GET /api/welcome：还没和元说过话、也没走完时 show 为真。steps 是这台要走的几步（配置文件里写了模型的没有 brain）；month_caps 是每月上限的几个现成数（美元，null 是不设）；jobs 是第一件活的几个现成说法。
 * POST { step } 记下走到哪一步，done 是不再出现。 */
export type WelcomeResponse = { show: false } | { show: true; step: WelcomeStep; steps: WelcomeStep[]; month_caps: (number | null)[]; jobs: string[] };
/** look 不给是主人没换过元的头像；timezone 是 core 的时区，定时和流水的日子按它算。 */
export type MetaResponse = { name: string; look?: import('./look.ts').Look; model_configured: boolean; key_present: boolean; timezone: string; machine: import('./machine.ts').MachineInfo };

export * from './attachments.ts';
export * from './ledger.ts';
export * from './activity.ts';
export * from './worker.ts';
export * from './health.ts';
export * from './push.ts';
export * from './agent.ts';
export * from './channels.ts';
export * from './schedules.ts';
export * from './pulse.ts';
export * from './recents.ts';
export * from './intro.ts';
export * from './suggestions.ts';
export * from './activities.ts';
export * from './learn.ts';
export * from './brain.ts';
export * from './settings.ts';
export * from './policy.ts';
export * from './inbox-wording.ts';
export * from './status-wording.ts';
export * from './conversations.ts';
export * from './transcript.ts';
export * from './report.ts';
export * from './reactions.ts';

export type ThreadView = { id: string; title: string; updated_at: string; status: string; first_event_id: string | null };
export type ThreadsResponse = { threads: ThreadView[] };
export type ReportCategory = 'progress' | 'milestone' | 'blocked' | 'needs_approval' | 'failed' | 'done';
export type ReportFact = { id: number; ticket_id: string; category: ReportCategory; at: number };
export type ReportTask = { /** 没仓库的票：只交文件，内容没人核实。 */ plain?: boolean; /** 改元自己的票做完了，改动还在任务分支上。 */ landable?: boolean; approval_hint?: string; user_denied_actions?: string[]; worker_quota?: import('./worker.ts').WorkerQuota; id: string; title: string; status: TicketStatus; outcome: import('./ledger.ts').TicketOutcome | null; report_mode: ReportMode; approval?: string; blocked_actions?: { action: string; attempted: boolean }[]; denied_actions?: string[]; stopping?: boolean; unknown?: boolean; tests_not_run?: string | null; delegation_pending?: boolean; question_open?: boolean; delegation_resuming?: boolean; delegation_count?: number; stuck?: string[]; test_edits?: string[] };

/** 界面线（ADR-050）：线程头需要的只读信息。intent_frame 随 D62 由 router 线补，没有时为 null（第 200 条）。 */
export type IntentFrame = { text: string; assumptions: string[] };
export type TaskThreadResponse = { id: string; goal: string; intent_frame: IntentFrame | null; created_at: string; started_at: string | null; ended_at: string | null };
/** 结果卡一行（D57、ADR-051）：只写能从账本或 git 证明的事；依据 = 来源 + 原始值。 */
export type ResultRow = { id: 'files' | 'uncommitted' | 'commits' | 'push' | 'scope' | 'denied' | 'tests' | 'verify' | 'tamper'; kind: 'did' | 'no'; text: string; source: string; evidence: string };
/** core 亲手查过的一样成品：文件打得开吗、网页报不报错、链接在不在。skipped 是没法判（没装 Chrome、网站挡机器），不算没过。text 是给主人看的半句，接在 target 后面。 */
export type DeliveryCheck = { kind: 'file' | 'page' | 'links'; target: string; status: 'pass' | 'fail' | 'skipped'; text: string };
/** 没仓库的任务的结果卡：交了哪些文件、做了多久、谁做的、工人自己怎么说（只当数据显示）。 */
export type PlainResult = { artifacts: import('./agent.ts').AgentFile[]; /** 给主人看的关键交付物（工人标的，没标就挑文档）。 */ docs: import('./agent.ts').AgentFile[]; started_at: string | null; ended_at: string | null; elapsed_ms: number | null; worker: string; worker_said: string | null; /** 最后一轮交活时查的；老任务没有。 */ checks: DeliveryCheck[] };
/** 元看交付时觉得可能没做到的一件；disclosed 是工人自己说了没做。只是提醒，不改任务状态。 */
export type DeliveryNote = { item: string; why: string; disclosed: boolean };
export type ResultCardResponse = { id: string; did: ResultRow[]; not: ResultRow[]; summary: string; judge: DeliveryNote[]; plain?: PlainResult; elapsed_ms?: number | null; feedback?: Rating; /** 工人干活的目录还在时给：任务目录或 worktree。 */ folder?: string };
export * from './archive.ts';
export * from './bots.ts';
export * from './look.ts';
export * from './commands.ts';

export * from './task-panel.ts';
export * from './task-state.ts';
export * from './clock.ts';
export * from './bootstrap.ts';
export * from './machine.ts';
