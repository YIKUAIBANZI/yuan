// tests_prove：工人加或改的测试在改动前失败、改动后通过；tests_pass：仓库全量测试，只在点名时跑。
export const COMPLETION_CRITERIA = ['new_commit', 'clean_tree', 'tests_prove', 'tests_pass'] as const;
// 说清是核实这边没跑：工人自己可能跑过，两句话不能打架。
export const TESTS_NOT_RUN_TEXT = '核实没跑测试（仓库没有测试命令）';
export function testsNotRunText(mandate: { tests_not_run?: string; tests_not_run_reason?: string }): string | null {
  if (mandate.tests_not_run === 'repo_exempt') return `未跑测试（仓库豁免：${mandate.tests_not_run_reason}）`;
  return mandate.tests_not_run === 'repo_unconfigured' ? TESTS_NOT_RUN_TEXT : null;
}
export type CompletionCriterion = typeof COMPLETION_CRITERIA[number];
export const ACTION_CATEGORIES = ['worktree_read_write', 'test', 'local_commit', 'push', 'merge', 'publish', 'deploy', 'external_send', 'delete_outside', 'spend', 'credentials', 'rewrite_memory', 'core_port'] as const;
export type ActionCategory = typeof ACTION_CATEGORIES[number];
// 对 Banz 说的动作名（第 215 条）：用户可见文本不出现 push 这类内部键名；没登记的原样给出。
export const ACTION_LABELS: Record<string, string> = {
  worktree_read_write: '改任务目录里的文件', test: '跑测试', local_commit: '本地提交', push: '推送代码', merge: '合并分支', publish: '发布包', deploy: '部署',
  external_send: '对外发送', delete_outside: '删除任务目录外的文件', spend: '花钱', credentials: '动用凭据', rewrite_memory: '改写记忆', core_port: '访问元的端口',
  install_software: '安装软件', external_tool: '外部工具调用', worker_permission: '工人权限请求', steer_action: '超范围的补充', task_grant: '这一单的临时权限',
};
export function actionLabel(action: string): string { return Object.hasOwn(ACTION_LABELS, action) ? ACTION_LABELS[action] ?? action : action; }
export const TICKET_STATUSES = ['open', 'running', 'waiting_user', 'ended'] as const;
export type TicketStatus = typeof TICKET_STATUSES[number];
export type TicketOutcome = 'done' | 'end' | 'failed' | 'cancelled';
export const ASSIGNMENT_STATUSES = ['queued', 'starting', 'running', 'stop_requested', 'stopped', 'completed', 'failed', 'unknown'] as const;
export type AssignmentStatus = typeof ASSIGNMENT_STATUSES[number];
export type Ticket = { id: string; title: string; goal: string; status: TicketStatus; outcome: TicketOutcome | null; accepted_at: string | null; accepted_session: string | null; branch_discarded_at: string | null; mandate: string; origin_thread_id: string; report_mode: import('./index.ts').ReportMode; created_at: string; updated_at: string; /** 交给哪个 bot 做的；工人的票为 null。 */ bot_id?: string | null };
export type Assignment = { process_group_id?: number | null; id: string; ticket_id: string; session_id: string; worker: string; node_id: string; status: AssignmentStatus; pid: number | null; process_command: string | null; last_event_seq: number | null; started_at: string | null; ended_at: string | null; error: string | null; cancel_kind: 'steer' | 'user' | 'pause' | null };
export type WorkerSession = { id: string; worker: string; external_id: string | null; node_id: string; cwd: string | null; branch: string | null; baseline: string | null; created_at: string };
export const PROGRESS_EVENT_KINDS = ['message_chunk', 'thought', 'tool_result', 'plan'] as const;
// verify：验收报告整份落账，看板从结果卡看，不进事件流。verifying、upstream_retry、stalled：元记的状态，算进 TaskView.activity 给人看。
export const LEDGER_ONLY_EVENT_KINDS = ['usage_update', 'available_commands_update', 'session_info_update', 'config_option_update', 'verify', 'verifying', 'upstream_retry', 'stalled', 'refs_touched', 'refs_elsewhere', 'dir_baseline'] as const;
export type WorkerEventsResponse = { events: WorkerEvent[]; next_after: number | null; through?: number };
export type WorkerEvent = { id: number; assignment_id: string; kind: string; payload: string; at: string };
export type Effect = { id: string; op_id: string; kind: 'start_assignment' | 'resume' | 'send_cancel' | 'notify' | 'send_steer' | 'discard_branch' | 'reject_permission' | 'delegate_question' | 'execute_approval' | 'channel_send'; payload: string; status: 'pending' | 'inflight' | 'done' | 'failed'; attempts: number; next_at: string | null; result: string | null; created_at: string };
/** paused：主人暂停的，不算「等你」，点继续就接着做。 */
export type WaitingOn = 'question' | 'blocked' | 'delegating' | 'paused';
export type TaskView = { /** 工人的票此刻能做的几件事，看板菜单照着画。 */ controls?: TaskControl[]; /** 正在暂停：请求已发给工人，还没确认停下。 */ pausing?: true; /** 停下以后要换给谁；换完就没了。 */ switching_to?: string; /** 这张票第一次开工的时刻；还没开工不给。 */ started_at?: string; /** 工人在跑时给：此刻在干什么、多久没动静。 */ activity?: import('./activity.ts').WorkerActivity; /** 工人自己的待办清单做到第几项（最近一轮的最后一份）；工人没列清单不给。 */ progress?: { done: number; total: number }; /** 服务端按实际等待项与本轮完成回执计算；waiting_user 时提供。 */ can_accept?: boolean; /** 交给 bot 的票：没有工人和分支，worker 为空串、assignment_ids 为空；status 由票的状态换算（open→queued，running、waiting_user→running，ended→completed、failed 或 stopped）；在问元时 waiting_on 是 question。 */ bot?: import('./bots.ts').TaskBot; /** bot 的票结束的时刻；工人的票不给。 */ ended_at?: string; /** 这张票给工人的外部工具白名单：服务名，或 服务名.工具名。 */ tools?: string[]; worker_quota?: import('./worker.ts').WorkerQuota; waiting_on?: WaitingOn; /** 后面哪一单拿这一单的产物接着做；它随那一单一起验收。 */ used_by?: string; event_entry_count?: number; id: string; rev: number; report_mode: import('./index.ts').ReportMode; assignment_ids: string[]; title: string; worker: string; branch: string | null; baseline: string | null; status: AssignmentStatus; ticket_status: TicketStatus; outcome: TicketOutcome | null; accepted_at: string | null; branch_discarded_at: string | null; steers: SteerView[]; delegations: DelegationView[]; wording: { recorded: string; delivered: string | null; confirmed: string | null }; events: WorkerEvent[];
  /** 这张票是哪份清单的哪一步；held 为真时它不单独等验收，随清单的终点票一起收。 */ plan?: { id: string; key: string; held: boolean };
  /** 这张票接手的是哪张没做成的票：from 是原票，worker 是原来那个工人，reason 是一句没做完的原因。 */ handover?: { from: string; worker: string; reason: string };
  /** 接管链：从最早那张票的工人到这张票的工人，有 handover 才给。 */ chain?: string[];
  /** 这张没做成的票被哪张票接手了；看板列表只列接手的那张。 */ taken_over_by?: { id: string; worker: string } };
/** pause 暂停；resume 从暂停或额度停下的地方继续；switch 换工人（在跑的先停下再换，停着的当场换，没做成的另开接手票）；stop 停止任务。 */
export type TaskControl = 'pause' | 'resume' | 'switch' | 'stop';
/** 换工人：现在的工人、一句没做完的原因（还在做或暂停的不给）、能选的工人（推荐的在最前，带一句理由；same 是原来那个续做，只在没做成的票上有）。 */
export type TakeoverResponse = { worker: string; reason?: string; options: { worker: string; recommended?: boolean; why?: string; same?: boolean }[] };
/** tasks 是一页：没结束的和最近结束的；more 时用 next_before 取更早结束的。 */
export type TasksResponse = { tasks: TaskView[]; worker_event_cursor: number; plans: PlanView[]; more: boolean; next_before?: string };
export type TaskStreamEvent = { type: 'task.updated'; data: TaskView } | { type: 'worker.event'; data: WorkerEvent } | { type: 'plan.updated'; data: PlanView };
export type PlanStepStatus = 'pending' | 'running' | 'judging' | 'passed' | 'stopped' | 'dropped';
export type PlanStepView = { collaboration?: { product:string; review:string; phase:string }; key: string; title: string; expect: string; worker: string | null; model: string | null; effort: string | null;
  /** 交给专岗的步骤：哪个岗、交接单、做的时候问过谁。worker 是 null。 */
  bot?: { name: string; id?: string; conv?: string }; checks?: string[]; hand?: import('./bots.ts').HandBack; asks?: import('./bots.ts').PeerAsk[]; started_at?: string; ended_at?: string;
  after: string[]; status: PlanStepStatus; ticket_id: string | null; redo_of: string | null; note: string | null };
/** turn_id 是最近一次写这份清单的那一轮：看板把进度行挂在那句回话下面。 */
export type PlanView = { id: string; turn_id: string; title: string; status: 'active' | 'done' | 'stopped'; stop_reason: 'stopped' | 'cancelled' | null; rev: number;
  steps: PlanStepView[]; revisions: { rev: number; reason: string | null; at: string; diff: unknown }[] };

export type SteerAction = ActionCategory;
export type SteerStatus = 'recorded' | 'cancelling' | 'delivered' | 'adopted' | 'blocked' | 'refused' | 'dropped' | 'failed';
export type Steer = {id:string;ticket_id:string;source:'card'|'router';text:string;router_text:string|null;status:SteerStatus;assignment_id:string|null;reason:string|null;created_at:string;delivered_at:string|null;adopted_at:string|null;op_id:string};
export type SteerView = Pick<Steer,'id'|'text'|'status'|'created_at'> & {wording:string;router_text?:string;/** 这句带的文件；带了的话 text 里那几行路径已经去掉。 */ attachments?:import('./attachments.ts').InboundFile[]};
/** 任务详情里的一段：工人连着说的一段话，或者连着的一串工具调用（界面折成一行）。 */
/** 一步工具调用。tool 是干的哪类事（工人协议里的 kind），决定行首的图标；failed 是没成或被拒。 */
export type TaskStep = { id: number; at: string; text: string; tool: StepTool; failed?: true };
export type StepTool = 'read' | 'edit' | 'run' | 'search' | 'web' | 'other';
/** final：说完这段这一轮就正常收工了，是交活的话，不是路上的旁白。 */
export type TaskTranscriptEntry =
  | { kind: 'said'; id: number; at: string; text: string; final?: true; /** 收工那段拆好的样子；?lean=1 才带。 */ report?: import('./report.ts').WorkerReport }
  | { kind: 'tools'; id: number; at: string; steps: TaskStep[] };
/** 点开一步看到的：跑了什么、动了哪个文件、回了什么。都是工人的原始数据，没有就不给。 */
export type TaskStepResponse = { command?: string; path?: string; url?: string; output?: string; diffs?: { path: string; before: string; after: string }[]; cut?: true };
/** 换人那一处：from 是原票，worker 没做完（reason），next 接手；at 是接手票开出的时刻，之后的条目是 next 的。 */
export type TaskHandover = { at: string; from: string; worker: string; next: string; reason: string };
/** through 是折到的最后一条工人事件号；没变就是没有新东西。接手的票 entries 从最早那张票说起，handovers 是中间每次换人。 */
export type TaskTranscriptResponse = { entries: TaskTranscriptEntry[]; through: number; handovers?: TaskHandover[] };
export type Approval = {id:string;ticket_id:string;action:string;detail:string;status:'pending'|'denied'|'approved'|'expired';decided_at:string|null;executed_at?:string|null;exec_result?:string|null;approved_session?:string|null;short_code?:string|null};
/** 元问了、主人还没回话的一件事。event_id 是主人当时那句话；ask_event_id 是元问出口的那句（那一轮没落下话就是 null），看板「去回话」跳到它并对它回复；conv 是在哪条对话里问的，主线不带。 */
export type WaitView = {id:string;title:string;missing:string;asked_at:string;due:string|null;event_id:string;ask_event_id:string|null;conv?:string};
/** expired：这张审批卡批了也没用了，值是为什么；看板只留收起。 */
export type InboxItem = {expired?:string;retryable?:true;wait?:WaitView;push?:import('./push.ts').PushTarget;approvable?:boolean;watchdog?:{rule:string;last_event_at:string|null};quota?:{workers:string[]};id:string;kind:'approval'|'alert'|'question'|'wait';ref_id:string|null;body:unknown;status:'open'|'resolved';created_at:string;approval?:Omit<Approval,'detail'> & {detail:unknown};context?:{ticket_id?:string;task_title:string;worker:string|null;worktree:string|null;branch:string|null};instruction?:string;recovery?:{ticket_id:string;actions:{id:'accept'|'abandon';label:string}[]}};
export type InboxResponse = {items:InboxItem[]};
export type InboxStreamEvent = {type:'inbox.added'|'inbox.resolved';data:InboxItem};
export type ReviewFileKind = 'test' | 'config' | 'script' | 'lockfile' | 'package_manifest';
export type ReviewFile = { path: string; kind: ReviewFileKind };
export type ChangesResponse = {available:boolean;review_files:ReviewFile[]|null;path?:string|null;reason?:string;log?:string;stat?:string;uncommitted?:string;diff?:string;truncated?:boolean};

export type Delegation = { id: string; op_id: string; ticket_id: string; assignment_id: string; question: string; answer: string | null; basis: string | null; status: 'pending' | 'answered' | 'escalated' | 'overturned'; created_at: string; answered_at: string | null; overturned_at: string | null };
/** superseded：上报前任务就变了，没出提问卡。closed：上报了，提问卡已被回答、补充或收尾收口。 */
export type DelegationView = Delegation & { superseded: boolean; closed: boolean };
