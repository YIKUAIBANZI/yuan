import type { SkillProposal, SkillTrial } from './learn.ts';
// 元这一轮在干什么：步骤行、浮窗那句「正在做什么」、文件卡都从这里来，由代码生成。
// 措辞照 docs/design/v1/ui.md 第 2、4 节。
export type AgentState = 'idle' | 'think' | 'work';
/** conv：哪条对话的；不带就是元的主线。 */
export type AgentStatus = { state: AgentState; doing: string | null; turn_id: string | null; tasks_running: number; conv?: string;
  /** 这一轮在等哪一家；switched 是这一轮换过家了。 */
  brain?: { label: string; switched: boolean } };
export type StepStatus = 'running' | 'done' | 'failed';
export type AgentStep = {
  id: string;
  turn_id: string;
  seq: number;
  tool: string; // MCP 工具记成 mcp:<服务>
  verb: string; // 清单里的动词：跑、读、搜、建日程……
  title: string; // 清单里的参数：命令第一行、路径、搜索词……
  status: StepStatus;
  detail: string; // 参数每行一个「键: 值」，一行「——」，再是结果开头；≤2KB，没成的 ≤16KB、头尾都留
  started_at: string;
  ended_at: string | null;
  /** 哪条对话的；不带就是元的主线。 */
  conv?: string;
};
/** width、height：是图片、读得出来才有，看板据此先占位。 */
export type AgentFile = { id: string; turn_id: string | null; ticket_id: string | null; path: string; name: string; rel_path?: string | null; size: number; width?: number; height?: number; created_at: string };
export type AgentStreamEvent =
  | { type: 'agent.step'; data: AgentStep }
  | { type: 'agent.status'; data: AgentStatus }
  | { type: 'agent.file'; data: AgentFile };

type Words = { done: (n: number, names: string[]) => string; now: (name: string) => string; unit: string };
const w = (done: (n: number) => string, now: string, unit: string): Words => ({ done, now: () => now, unit });

const WORDS: Record<string, Words> = {
  bash: w((n) => `运行了 ${n} 条命令`, '正在运行命令', '条'),
  read_file: w((n) => `读取了 ${n} 个文件`, '正在读取文件', '个'),
  write_file: w((n) => `写入了 ${n} 个文件`, '正在写入文件', '个'),
  web_search: w((n) => `搜索了 ${n} 次`, '正在搜索', '次'),
  web_fetch: w((n) => `读取了 ${n} 个网页`, '正在读取网页', '个'),
  remember: w((n) => `记录了 ${n} 条记忆`, '正在记录', '条'),
  read_memory: w((n) => `查阅了 ${n} 次记忆`, '正在查阅记忆', '次'),
  propose_forget: w((n) => `提出删除 ${n} 条记忆`, '正在整理待删除的记忆', '条'),
  consolidate_now: w(() => '整理了记忆', '正在整理记忆', '次'),
  dispatch_task: w((n) => `派出了 ${n} 个任务`, '正在派出任务', '个'),
  list_tasks: w((n) => `查看了 ${n} 次任务`, '正在查看任务', '次'),
  list_worker_tools: w((n) => `查看了 ${n} 次外部工具`, '正在查看外部工具', '次'),
  steer_task: w((n) => `补充了 ${n} 条任务说明`, '正在补充任务说明', '句'),
  cancel_task: w((n) => `停止了 ${n} 个任务`, '正在停止任务', '个'),
  takeover_task: w((n) => `更换了 ${n} 次工人`, '正在更换工人', '次'),
  cancel_plan: w((n) => `停止了 ${n} 份清单`, '正在停止清单', '份'),
  get_quota: w((n) => `查看了 ${n} 次额度`, '正在查看额度', '次'),
  list_learned: w((n) => `查看了 ${n} 次学到的内容`, '正在查看学到的内容', '次'),
  undo_learned: w((n) => `撤销了 ${n} 条学到的内容`, '正在撤销学到的内容', '条'),
  delegate_external_ai: w((n) => `向外部 AI 派出了 ${n} 个任务`, '正在向外部 AI 派出任务', '个'),
  track_external_ai: w((n) => `查看了 ${n} 次外部 AI 进度`, '正在查看外部 AI 进度', '次'),
  'mcp:browser': w((n) => `操作了 ${n} 次浏览器`, '正在操作浏览器', '次'),
  'mcp:profile': w((n) => `操作了 ${n} 次浏览器`, '正在操作浏览器', '次'),
  'mcp:chrome': w((n) => `操作了 ${n} 次 Chrome`, '正在操作 Chrome', '次'),
  'mcp:computer': w((n) => `操作了 ${n} 次电脑`, '正在操作电脑', '次'),
  accept_task: w((n) => `验收了 ${n} 个任务`, '正在验收', '个'),
  land_task: w((n) => `合并了 ${n} 个任务`, '正在合并', '个'),
  schedule: w((n) => `更新了 ${n} 次日程`, '正在更新日程', '次'),
  send_file: w((n) => `发送了 ${n} 个文件`, '正在发送文件', '个'),
  wait_owner: w(() => '记录了待回复事项', '正在记录待回复事项', '次'),
  list_waits: w(() => '查看了待回复事项', '正在查看待回复事项', '次'),
  settle_wait: w((n) => `处理了 ${n} 件待回复事项`, '正在处理待回复事项', '件'),
  read_activity: w((n) => `查看了 ${n} 次活动`, '正在查看活动', '次'),
  jot: w((n) => `记录了 ${n} 条随记`, '正在记录随记', '笔'),
  intro: w((n) => `更新了 ${n} 次导入信息`, '正在查看导入信息', '次'),
  change_setting: w((n) => `更改了 ${n} 项设置`, '正在更改设置', '次'),
  undo_setting: w((n) => `撤销了 ${n} 项设置`, '正在撤销设置', '次'),
  create_bot: w((n) => `创建了 ${n} 个 bot`, '正在创建 bot', '个'),
  propose_bot: w((n) => `提议了 ${n} 个 bot`, '正在准备 bot 提议', '个'),
  setup_delivery_team: w(() => '创建了产品岗和验收岗', '正在创建产品岗和验收岗', '次'),
  set_role: w(() => '更新了岗位说明', '正在更新岗位说明', '次'),
  propose_routine: w((n) => `提议了 ${n} 条定时`, '正在准备定时提议', '条'),
  set_bot_model: w((n) => `更换了 ${n} 次 bot 模型`, '正在更换模型', '次'),
  set_bot_pulse: w((n) => `更改了 ${n} 次 bot 主动设置`, '正在更改 bot 主动设置', '次'),
  set_bot_kit: w((n) => `分配了 ${n} 次工具`, '正在分配工具', '次'),
  hand_back: w(() => '填写了交接单', '正在填写交接单', '次'),
  ask_peer: w((n) => `询问了上一步 ${n} 次`, '正在询问上一步', '句'),
  plan: w(() => '安排了步骤', '正在安排步骤', '次'),
  judge_step: w((n) => `检查了 ${n} 个步骤`, '正在检查交付内容', '步'),
  propose_skill: w((n) => `编写了 ${n} 个技能`, '正在编写技能', '个'),
  assign_bot: w((n) => `交办了 ${n} 件任务`, '正在交办任务', '件'),
  steer_bot: w((n) => `给 bot 补充了 ${n} 次说明`, '正在给 bot 补充说明', '句'),
  answer_bot: w((n) => `回复了 bot ${n} 次`, '正在回复 bot', '句'),
  ask_yuan: w((n) => `询问了元 ${n} 次`, '正在询问元', '句'),
  open_side: w((n) => `新建了 ${n} 个旁聊`, '正在新建旁聊', '个'),
  list_origins: w((n) => `查询了 ${n} 次来源`, '正在查询来源', '次'),
};
// 两个工具合成一组
const GROUP_OF: Record<string, string> = { recall: 'read_memory', get_task: 'list_tasks' };
const groupOf = (tool: string) => GROUP_OF[tool] ?? tool;

function wordsFor(group: string): Words {
  const known = WORDS[group];
  if (known) return known;
  if (group === 'skill') {
    return { done: (_n, names) => (names.length === 1 ? `使用了技能「${names[0]}」` : `使用了 ${names.length} 个技能`), now: (name) => `正在查看技能「${name}」`, unit: '个' };
  }
  if (group.startsWith('mcp:')) {
    const svc = group.slice(4);
    return w((n) => `调用了 ${n} 次 ${svc}`, `正在调用 ${svc}`, '次');
  }
  return w((n) => `使用了 ${n} 次 ${group}`, `正在使用 ${group}`, '次');
}

// 目标本来就已经成立、这一步没事可做：不算失败，也不算这一步做成的。
export const ALREADY: Record<string, { verb: string; done: (n: number) => string }> = {
  accept_task: { verb: '已验收过', done: (n) => `${n} 个任务已验收过` },
  cancel_task: { verb: '已结束', done: (n) => `${n} 个任务已结束` },
};
export const isAlready = (s: Pick<AgentStep, 'tool' | 'status'> & { verb?: string }): boolean =>
  s.status === 'done' && s.verb !== undefined && ALREADY[s.tool]?.verb === s.verb;

type SummaryStep = Pick<AgentStep, 'tool' | 'title' | 'status'> & { verb?: string };
export type SummaryPart = { text: string; tone: 'done' | 'bad' | 'now' };
const SEP: SummaryPart = { text: ' · ', tone: 'done' };

// 按 tool 归组，组序 = 首次出现；进行中的那一段放最后
export function stepSummaryParts(steps: SummaryStep[]): SummaryPart[] {
  const groups = new Map<string, { ended: number; failed: number; already: number; names: Set<string> }>();
  let running: Pick<AgentStep, 'tool' | 'title'> | null = null;
  for (const s of steps) {
    const key = groupOf(s.tool);
    const g = groups.get(key) ?? { ended: 0, failed: 0, already: 0, names: new Set<string>() };
    groups.set(key, g);
    if (s.status === 'running') {
      running = s;
      continue;
    }
    if (isAlready(s)) {
      g.already++;
      continue;
    }
    g.ended++;
    if (s.status === 'failed') g.failed++;
    g.names.add(s.title);
  }
  const parts: SummaryPart[] = [];
  for (const [key, g] of groups) {
    if (g.ended) {
      const words = wordsFor(key);
      if (parts.length) parts.push(SEP);
      parts.push({ text: words.done(g.ended, [...g.names]), tone: 'done' });
      if (g.failed) {
        const tail = g.failed < g.ended ? `，${g.failed} ${words.unit}失败` : g.ended === 1 ? '，失败' : '，全部失败';
        parts.push({ text: tail, tone: 'bad' });
      }
    }
    const already = ALREADY[key];
    if (already && g.already) {
      if (parts.length) parts.push(SEP);
      parts.push({ text: already.done(g.already), tone: 'done' });
    }
  }
  if (running) {
    if (parts.length) parts.push(SEP);
    parts.push({ text: wordsFor(groupOf(running.tool)).now(running.title), tone: 'now' });
  }
  return parts;
}

export const stepSummary = (steps: SummaryStep[]): string =>
  stepSummaryParts(steps).map((p) => p.text).join('');

// 浮窗胶囊那句：按这一轮最新的工具事件生成，不带名字不带标点
export function doingText(tool: string, args: Record<string, unknown>): string {
  if (tool === 'web_fetch') {
    const host = typeof args.url === 'string' && URL.canParse(args.url) ? new URL(args.url).hostname : '';
    return host && host.length <= 28 ? `正在读取 ${host}` : '在读网页';
  }
  if (tool === 'steer_task' || tool === 'cancel_task') return '正在等待工人';
  if (tool === 'skill') return '正在查看技能';
  return wordsFor(groupOf(tool)).now('');
}

// 元页（ui.md 第 9 节）。路径里的家目录已写成 ~。
// version：现在生效的是第几版；大于 1 才有得撤。
// kind 只在 SOP 时有：主人的固定流程，和做法知识同库，靠它区分。
// builtin：随代码发的技能（数据目录里没有同名的才算），不归档、不记版本。
export type SkillView = { name: string; description: string; domain?: string; author?: 'yuan'; kind?: 'sop'; version?: number; builtin?: true };
export type SkillEventKind = 'proposed' | 'live' | 'asked' | 'approved' | 'rejected' | 'archived' | 'used';
export type SkillEventView = { id: string; name: string; kind: SkillEventKind; reasons: string[]; at: string };
export type PendingSkill = { name: string; description: string; domain?: string; body: string; reasons: string[]; at: string };
/** 元照别人写的东西存的技能，跟在它那句话下面的卡；主人点了「学」才生效。id 是那次提的编号。 */
export type SkillCard = { id: string; name: string; description: string; body: string; from: string };
export type SkillCardState = { id: string; state: 'open' | 'learned' | 'declined' };
export type SkillsResponse = {
  /** trial 只在元自己学的技能上有。 */
  live: (SkillView & { used: number; last_used_at: string | null; trial?: SkillTrial })[];
  pending: PendingSkill[];
  /** 对话里那些卡各走到哪。 */
  cards: SkillCardState[];
  /** 等主人定的改动和归档提议。 */
  proposals: SkillProposal[];
  events: SkillEventView[];
};
export type ModelLine = { role: 'router' | 'fallback' | 'consolidate'; provider: string | null; model: string | null };
export type ProfileResponse = {
  name: string;
  hands: { workspace: string; read: string[]; write: string[] };
  skills: SkillView[];
  models: ModelLine[];
};
// SOUL.md / AGENTS.md 编辑。mtime_ms 用来认「磁盘上被别处改了」。
export const TEXT_NAMES = ['SOUL.md', 'AGENTS.md'] as const;
export type TextName = (typeof TEXT_NAMES)[number];
export type TextFileResponse = { name: TextName; content: string; mtime_ms: number };
// PUT 时 base_mtime_ms 和磁盘对不上 → 409，带磁盘上的内容；force 为真时直接覆盖（「用我的」）。
export type TextConflictResponse = { error: 'conflict'; disk: TextFileResponse };
// 文件卡和预览。exists 为假时卡片显示「不在了」。
// archived_at 只有元做出来的文件有（主人传来的没有这一项）：null 是在 Space 里，有值是归档了。
/** page：网页才有，放进沙盒框里预览的地址，core 重启就作废。 */
export type FileView = AgentFile & { exists: boolean; archived_at?: string | null; page?: string };
// 产出库：元做出来的所有文件，新的在前；task 是来源任务名，对话里直接产出的为 null。
export type OutputFile = AgentFile & { task: string | null };
export type FilesResponse = { files: OutputFile[] };
