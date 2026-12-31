import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { slashed } from '../platform/paths.ts';
import { z } from 'zod';
import { load } from 'js-yaml';
import type { ForgetCounts, ForgetPreview } from '@yuan/shared/forget';
import type { Ledger } from '../ledger/db.ts';
import { parseMemory, splitLines } from './format.ts';
import { redact } from './redact.ts';
import { keptRoot } from '../ledger/kept.ts';
import { dataBlock } from '../agent/data.ts';
import { isSnapshotName } from '../ops/backup-lock.ts';
import { picturesDir } from '../workers/run/pictures.ts';

/** 备份写到一半的 .tmp-、忘掉时删到一半的 .forget-：都不算一份备份，里面却有原话。 */
export const isPartialSnapshot = (name: string) => /^\.(?:tmp|forget)-/.test(name);
export const forgetTerms = z.array(z.string().trim().min(1).refine(s => !/[\r\n\0]/.test(s))).min(1).max(10);
export const forgetHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const normalizeTerms = (terms: string[]) => [...new Set(forgetTerms.parse(terms))].sort();
/** 流水、账本、会话把话存成 JSON，引号、反斜线、制表符都转过义，JSON 里还会再套 JSON：找的时候连这几层写法一起找。 */
export const writtenForms = (terms: string[]) => [...new Set(terms.flatMap(term => {
  const forms = [term]; for (let layer = 0; layer < 3; layer++) forms.push(JSON.stringify(forms[layer]).slice(1, -1));
  return forms;
}))];
type Line = { file: string; line: number; hash: string; summary: string; event_id?: string; item_id?: string };
type File = { file: string; hash: string; summary: string; attachment?: true; /** 任务旧版的副本：绝对路径，整个删。 */ kept?: true };
type Row = { table: string; rowid: number; columns: string[]; hash: string; summary: string };
export type ForgetScope = {
  archive_lines: Line[]; memory_items: Line[]; thread_cards: File[]; backups: File[];
  ledger_rows: Row[]; mandates: { id: string; hash: string; summary: string }[]; logs: Line[];
  // 评测数据（数据目录下 eval/，相对路径）和留出题（绝对路径）里命中关键词的文件。
  files: File[];
  event_ids: string[];
  // 历史里要连旧版本一起删的条目编号。
  item_ids: string[];
};
type ProposalBase = {
  ledger: Ledger; id: string; turn_id: string;
  digest: string; created_at: string; executed_at: string | null; tombstone_id: string | null;
};
export type PendingForgetProposal = ProposalBase & { status: 'pending'; terms: string[]; scope: ForgetScope };
export type ForgetProposal = PendingForgetProposal | ProposalBase & { status: 'executed' | 'superseded' | 'failed'; terms: string[] | null; scope: ForgetScope | ForgetCounts };
export type ForgetConfirmation = { nonce_hash: string; session_id: string; card_kind: string; card_id: string; action_digest: string; issued_at: string; used_at: string | null; confirm_method: string | null };
export class ForgetError extends Error {
  readonly code: 'nonce_invalid' | 'forget_preview_stale' | 'forget_failed' | 'filter_repo_missing';
  readonly step?: string;
  constructor(code: ForgetError['code'], step?: string) {
    super(code); this.name = 'ForgetError'; this.code = code; this.step = step;
  }
}

// 只枚举范围内普通文件；任何软链都拒绝，不能静默漏掉或跟随到其他数据目录。
function walkFiles(dir: string, skipGit: boolean): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('forget_path_symlink');
    if (stat.isFile()) { files.push(path); return; }
    if (!stat.isDirectory()) throw new Error('forget_path_not_regular');
    for (const name of readdirSync(path).sort()) {
      if (skipGit && path === dir && name === '.git') {
        const git = lstatSync(join(path, name));
        if (!git.isDirectory() || git.isSymbolicLink()) throw new Error('forget_git_not_standalone');
        continue;
      }
      walk(join(path, name));
    }
  };
  walk(dir); return files;
}
export function forgetFiles(dataDir: string, root: 'archive' | 'memory' | 'backups' | 'logs' | 'eval'): string[] {
  return walkFiles(join(dataDir, root), root === 'memory').map(path => relative(dataDir, path).split('\\').join('/'));
}
// 保留 CRLF、无末尾换行等字节；所有行号从 1 开始。
export const forgetLines = (text: string) => splitLines(text).map(line => line.raw + line.eol);
const includes = (text: string, terms: string[]) => terms.some(t => text.includes(t));
const intersect = (ids: unknown, events: Set<string>) => Array.isArray(ids) && ids.some(id => typeof id === 'string' && events.has(id));
/** 一段字里算不算提到了这个编号：账本、流水和 git 历史（Python 正则，按字节）用同一个写法，所以边界只认 ASCII。 */
export const wholeId = (literal: string) => `(?<![A-Za-z0-9_-])${literal}(?![A-Za-z0-9_:-])`;
export function forgetReferences(ids: string[]): (text: string) => boolean {
  const patterns = ids.map(id => new RegExp(wholeId(id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))));
  return text => patterns.some(pattern => pattern.test(text));
}

// 账本里不少内容列是 JSON（审批 detail、收件箱 body、工人事件 payload、mandate），下游直接 JSON.parse / json_extract。
// 整列换成裸 "[已忘掉]" 会让这些读取抛错，所以能解析的按结构擦：命中关键词或被删 event_id 的字符串整串换掉，键同理，结构保留。
// 擦完仍含关键词（例如被转义）时退回整列替换，宁可丢结构也不留原文。
export function forgetScrub(text: string, terms: string[], eventIds: string[]): string {
  const ref = forgetReferences(eventIds); const forms = writtenForms(terms); const hit = (s: string) => includes(s, forms) || ref(s);
  const walk = (v: unknown): unknown => typeof v === 'string' ? (hit(v) ? '[已忘掉]' : v)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [hit(k) ? '[已忘掉]' : k, walk(x)])) : v;
  let parsed: unknown; try { parsed = JSON.parse(text); } catch { return '[已忘掉]'; }
  const out = JSON.stringify(walk(parsed));
  return hit(out) ? JSON.stringify('[已忘掉]') : out;
}
// mandate 保持合法 JSON：repo/allowed/forbidden/completion 等结构字段留给 runner 和看板，src_event_ids 清空并标 forgotten。
export function forgetMandate(text: string, terms: string[], eventIds: string[]): string {
  let base: Record<string, unknown> = {};
  try { const v = JSON.parse(forgetScrub(text, terms, eventIds)) as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) base = v as Record<string, unknown>; } catch { /* 擦不动就只留标记 */ }
  return JSON.stringify({ ...base, src_event_ids: [], forgotten: true });
}

// 内容列显式列举，不能改写主键、状态机或会话哈希。账本每个文本列都必须落在下面三张清单之一（forget-coverage 测试守着）。
export const FORGET_TEXT_COLUMNS: Record<string, string[]> = {
  inbound: ['body', 'schedule_name', 'reply_suffix'], worker_events: ['payload'], inbox_items: ['body'], effects: ['payload', 'result'],
  threads: ['title'], assignments: ['error', 'process_command'], approvals: ['detail', 'exec_result'],
  steers: ['text', 'router_text', 'reason'], report_batches: ['text'], board_audit_details: ['detail'],
  delegations: ['question', 'answer', 'basis'], consolidation_runs: ['event_ids', 'error'],
  sessions: ['cwd', 'branch'], action_receipts: ['ref'], episodes: ['title'], attention_events: ['ref'], versions: ['body', 'reason', 'ref', 'eval_ref'],
  brain_tool_calls: ['args', 'result'],
  activities: ['title', 'result'],
  feedback: ['detail'], agent_file_text: ['body'], turns: ['intent'],
  agent_steps: ['title', 'detail'], agent_files: ['path', 'name', 'rel_path'], chat_sys: ['text'], brain_permissions: ['detail', 'reason'],
  schedules: ['name', 'prompt','src_event_ids'], schedule_runs: ['note'], skill_events: ['name', 'reasons'], watchdog_alerts: ['detail'],
  channel_bindings: ['owner_label'], inbound_files: ['path', 'name'], waits: ['title', 'missing'],
  plans: ['title', 'src_event_ids', 'project_dir'], plan_steps: ['title', 'expect', 'spec', 'note'], plan_revisions: ['reason'],
  // 浅记命中就整行删（forgetExecute），不留擦过的空壳在背景里。
  recents: ['original', 'goal', 'text', 'topic', 'src_event_ids'],
  // 口味也整行删；证据里带着来源话的 event_id，那句话被忘了，规则跟着走。
  taste_rules: ['rule', 'evidence', 'counter'],
  // 推荐也整行删：擦剩的半句会被当成下一批的线索。
  suggestions: ['title', 'why', 'ask'],
  // 先做过的也整行删：标题是他那句话的转述，src_event_id 指着那句话。
  pulse_runs: ['title', 'src_event_id'],
  // 读来的条目也整行删：字和出处原话都是他在别的工具里说的话。
  intro_items: ['text', 'refs'],
  // artifact 里可能有技能名，和 skill_events.name 一样擦。
  learned: ['artifact', 'line'], dream_runs: ['report'],
  // 对话名是主人第一句的开头；seed 是开旁聊时带走的原话。
  conversations: ['title', 'cwd', 'seed'],
  // bot 的名字和岗位说明是主人的原话；技能名和 skill_events.name 一样擦。
  bots: ['name', 'role', 'skills', 'reason', 'domain', 'folder'],
  bot_routines: ['name', 'prompt'],
  task_grants: ['target'],
  ticket_versions: ['files'],
};
// 有专门擦法的列：任务书整张换成"[已忘掉]"并按结构擦 mandate / acceptance；预览表清载荷；线索卡路径随卡一起撤；
// 对话摘要整表删掉，下次回话后从擦过的流水重折。
export const FORGET_SPECIAL: Record<string, string[]> = {
  tickets: ['title', 'goal', 'mandate', 'acceptance', 'brief'], forget_proposals: ['terms_json', 'scope_json'], threads: ['card_path'],
  history_summaries: ['text'],
  // 全文索引和它的 FTS5 影子表：忘掉时整个清空重建（clearArchiveIndex），再从擦过的流水补。
  archive_index: ['file', 'event_id', 'conv', 'actor', 'type', 'at', 'about', 'text'], archive_index_files: ['file', 'inode', 'last'],
  archive_fts: ['text'], archive_fts_data: ['block'], archive_fts_docsize: ['sz'], archive_fts_idx: ['segid', 'term', 'pgno'], archive_fts_config: ['k', 'v'],
};
// 没有原文的列，每行一句为什么。
export const FORGET_NO_CONTENT: Record<string, string[]> = {
  action_receipts: ['turn_id', 'kind', 'op_id', 'created_at'], // id、枚举、时间
  activities: ['turn_id', 'root_id'], // id
  activity_reviews: ['conv', 'at'], // 对话 id、时间
  agent_file_text: ['file_id'], // id
  agent_files: ['id', 'turn_id', 'ticket_id', 'created_at', 'sha256', 'archived_at'], // id、时间、哈希
  agent_steps: ['id', 'turn_id', 'tool', 'verb', 'status', 'started_at', 'ended_at'], // 工具名、动词枚举、状态、时间
  approvals: ['id', 'ticket_id', 'action', 'status', 'decided_at', 'expires_at', 'executed_at', 'approved_session', 'short_code'], // 动作枚举、状态、时间、会话 id、短码
  assignments: ['id', 'ticket_id', 'session_id', 'worker', 'node_id', 'status', 'started_at', 'ended_at', 'cancel_kind'], // id、工人名、状态、时间、枚举
  attention_events: ['episode_id', 'kind', 'via', 'at'], // id、枚举、渠道、时间
  board_audit: ['at', 'action', 'actor_session', 'target_id'], // 动作名和 id；说明文字在 board_audit_details
  board_sessions: ['id', 'token_hash', 'created_at', 'expires_at', 'last_seen', 'revoked_at', 'label'], // id、哈希、时间、设备名（Chrome、Mac 应用）
  brain_order: ['brain'], // 大脑名
  brain_models: ['id', 'api', 'url', 'model', 'label', 'created_at'], // 主人填的模型配置：地址、模型 ID、显示名、时间
  brain_permissions: ['id', 'short_code', 'brain', 'channel', 'turn_id', 'tool', 'status', 'created_at', 'decided_at'], // id、短码、大脑名、工具名、状态、时间
  brain_picks: ['brain', 'model', 'effort', 'updated_at'], // 大脑和模型名、档位、时间
  brain_sessions: ['brain', 'channel', 'session_id', 'seen_id', 'seen_turn', 'stable', 'memory_hash', 'turn_blocks', 'updated_at'], // 名字、id、不变段和记忆块、背景各块的哈希、时间
  brain_waits: ['conv', 'notice_id'], // 对话 id、通知 id
  task_panel_state: ['namespace'], // 随机账本标识，不含原文
  task_panel_items: ['item_kind', 'item_id', 'marks', 'dismissed_at'], // 实体枚举、id、固定三种标记、时间
  task_panel_ranks: ['item_kind', 'item_id', 'scope'], // 实体枚举、id、分区（枚举和日期）
  task_panel_drop_ops: ['id', 'item_kind', 'item_id', 'state', 'created_at'], // id、实体/状态枚举、时间
  brain_tool_calls: ['turn_id', 'call_key', 'tool'], // 轮 id、调用哈希、工具名
  brain_switches: ['at', 'channel', 'turn_id', 'from_brain', 'to_brain', 'reason'], // 大脑名；reason 是失败类别枚举
  card_nonces: ['nonce_hash', 'session_id', 'card_kind', 'card_id', 'action_digest', 'issued_at', 'used_at', 'confirm_method'], // 哈希、id、枚举、时间
  channel_bindings: ['channel', 'owner_id', 'chat_id', 'context_token', 'bound_at', 'last_at'], // 平台账号 id、平台给的不透明令牌、时间
  channel_cursors: ['channel', 'value', 'updated_at'], // 轮询游标
  chat_sys: ['id', 'turn_id', 'created_at'], // id、时间
  bots: ['id', 'mcp', 'worker', 'status', 'created_at', 'settled_at', 'brain', 'model', 'effort', 'look', 'pulse'], // id、服务名、工人名、状态、时间、大脑和模型名、档位、头像、开关
  task_grants: ['id', 'ticket_id', 'scope', 'used_by', 'created_at', 'revoked_at'], // id、枚举、时间
  bot_routines: ['id', 'bot_id', 'cron', 'state', 'schedule_id', 'trial_inbound_id', 'created_at', 'settled_at'], // id、cron 表达式、枚举、时间
  conversations: ['id', 'kind', 'parent_id', 'agent', 'model', 'effort', 'session_id', 'pinned', 'position', 'created_at', 'archived_at', 'bot_id'], // id、枚举、agent 和模型名、会话 id、序号、时间
  consolidation_runs: ['id', 'device_id', 'day', 'variant', 'model', 'status', 'commit_sha', 'started_at', 'finished_at'], // id、枚举、模型名、提交哈希、时间
  delegations: ['id', 'op_id', 'ticket_id', 'assignment_id', 'status', 'created_at', 'answered_at', 'overturned_at'], // id、状态、时间
  deliveries: ['op_id', 'turn_id', 'target', 'sent_via', 'created_at'], // id、渠道名、时间
  devices: ['id', 'kind', 'capabilities', 'last_seen'], // 设备 id、类别、能力枚举的 JSON、时间
  effects: ['id', 'op_id', 'kind', 'status', 'next_at', 'created_at'], // id、枚举、时间
  episodes: ['id', 'intent', 'lane', 'status', 'opened_at', 'closed_at', 'first_inbound'], // intent 只存意图类别；其余 id、枚举、时间
  feedback: ['episode_id', 'target_kind', 'target_id', 'signal', 'at'], // id、枚举、时间
  brain_links: ['brain', 'mode'], // 大脑名、连接方式枚举
  forget_proposals: ['id', 'turn_id', 'digest', 'status', 'created_at', 'executed_at', 'tombstone_id'], // id、哈希、状态、时间
  history_summaries: ['scope', 'upto_event_id', 'updated_at'], // 范围名或线程 id、事件 id、时间
  inbound_files: ['id', 'inbound_id', 'created_at'], // id、所属话的 id、时间；文件本身由 scope.files 整个删
  inbound: ['id', 'source', 'thread_id', 'ticket_id', 'created_at', 'via', 'turn_id', 'platform_msg_id', 'episode_id', 'conv'], // id、枚举、平台消息号、时间
  inbox_items: ['id', 'kind', 'ref_id', 'status', 'created_at'], // id、枚举、时间
  memory_progress: ['device_id', 'last_consolidated_at'], // 设备 id、时间
  metrics_daily: ['day', 'metric'], // 日期、指标名
  plans: ['id', 'thread_id', 'episode_id', 'turn_id', 'status', 'stop_reason', 'created_at', 'updated_at'], // id、枚举、时间
  // key 是元起的短标识，带唯一约束、被 after 和步骤 id 引用，擦了会撞；diff 只有 key 名。
  plan_steps: ['id', 'plan_id', 'key', 'after', 'status', 'ticket_id', 'redo_of', 'old_tickets', 'updated_at'], // old_tickets 是票号数组
  plan_revisions: ['op_id', 'plan_id', 'turn_id', 'diff', 'at'],
  // 日期钟点、枚举、时间戳；原文只在 text、topic。
  recents: ['kind','reminder_cancelled_at','capture_key','due_on','review_on','archived_at','last_mentioned_at','id', 'on_date', 'at_time', 'end_date', 'remind_at', 'reminded_at', 'asked_at', 'source', 'status', 'expires_at', 'touched_at', 'created_at', 'updated_at'],
  model_calls: ['turn_id', 'episode_id', 'role', 'provider', 'model', 'stop_reason', 'requests', 'peak_input_tokens', 'at'], // id、枚举、厂商和模型名、请求次数和 token 数、时间
  quota_samples: ['who', 'window', 'resets_at', 'ref', 'at'], // 工人或大脑名、窗口名、时间；ref 是任务或轮次 id
  reactions: ['event_id', 'emoji', 'conv', 'at', 'told_at'], // id、一个表情、时间；那句话的原文现查流水，不存
  redactions: ['event_id', 'source', 'kind', 'tail_hash', 'at'], // 只记命中类别和尾部哈希，不存命中的原文
  replies: ['turn_id', 'inbound_id', 'published_at'], // id、时间
  reply_notes: ['turn_id', 'kind', 'ticket_ref', 'created_at'], // id、枚举、时间
  report_batches: ['op_id', 'inbound_id', 'thread_id', 'fact_ids'], // id 和 id 数组
  report_clocks: ['thread_id'], // id
  report_facts: ['op_id', 'ticket_id', 'category'], // id、枚举
  schedule_runs: ['id', 'schedule_id', 'due_at', 'started_at', 'ended_at', 'status', 'turn_id', 'inbound_id'], // id、状态、时间
  schedules: ['recent_id','purpose','notification_key','id', 'key', 'kind', 'cron', 'at', 'next_at', 'created_at', 'updated_at', 'deleted_at', 'conv'], // id、出厂键、cron 表达式、时间
  sessions: ['id', 'worker', 'external_id', 'node_id', 'created_at', 'baseline'], // id、工人名、提交哈希、时间
  skill_events: ['id', 'kind', 'turn_id', 'at'], // id、枚举、时间
  taste_rules: ['id', 'domain', 'status', 'created_at', 'activated_at', 'retired_at'], // id、枚举、时间
  learned: ['kind', 'action', 'at', 'told_turn', 'settled_at', 'settled_as'], // 枚举、轮次 id、时间
  dream_runs: ['id', 'job', 'day', 'started_at', 'ended_at', 'status'], // id、任务名、日期、状态、时间
  sqlite_sequence: ['name', 'seq'], // SQLite 自己的自增表
  steers: ['id', 'ticket_id', 'source', 'status', 'assignment_id', 'created_at', 'delivered_at', 'adopted_at', 'op_id'], // id、枚举、时间
  subscriptions: ['thread_id', 'ticket_id'], // id
  suggestions: ['id', 'status', 'created_at', 'closed_at'], // id、状态、时间
  pulse_runs: ['at', 'kind', 'inbound_id', 'turn_id', 'outcome', 'bot_id'], // 时间、枚举、id
  intro_items: ['id', 'run_id', 'kind', 'owner_said', 'status', 'memory_id', 'created_at', 'settled_at'], // id、枚举、时间
  intro_runs: ['id', 'sources', 'ticket_id', 'status', 'started_at', 'finished_at', 'learned_id'], // sources 只有每一路的数和状态
  threads: ['id', 'status', 'last_event_id', 'updated_at'], // id、状态、时间
  tickets: ['id', 'status', 'outcome', 'origin_thread_id', 'report_mode', 'created_at', 'updated_at', 'accepted_at', 'accepted_session', 'branch_discarded_at', 'origin_via', 'episode_id', 'usage', 'noted_at', 'conv', 'bot_id'], // id、枚举、时间；usage 是用量数字的 JSON
  ticket_versions: ['ticket_id', 'accepted_at', 'accepted_session', 'saved_at', 'commit_sha'], // id、时间、会话 id、提交哈希
  turns: ['id', 'via', 'source', 'status', 'started_at', 'ended_at', 'brain', 'episode_id', 'conv'], // id、枚举、时间
  wait_mentions: ['wait_id', 'turn_id', 'at'], // id、时间
  waits: ['id', 'episode_id', 'inbound_id', 'turn_id', 'due', 'status', 'snooze_until', 'asked_at', 'closed_at'], // id、日期、状态、时间
  versions: ['artifact', 'author', 'state', 'created_at'], // 产物名（带唯一约束，擦了会撞）、枚举、时间
  watchdog_alerts: ['id', 'assignment_id', 'rule', 'at', 'ticket_id'], // id、规则枚举、时间
  worker_events: ['assignment_id', 'kind', 'at'], // id、枚举、时间
  worker_models: ['worker', 'model'], // 工人名、模型 id
  worker_order: ['worker', 'position'], // 工人名、序号
  // 设置里的值是主人写的配置（规则、名字、文件夹路径），和 yaml、AGENTS.md 一样不归 forget 管；要删去设置里删。
  settings: ['key', 'value', 'updated_at'],
  setting_changes: ['key', 'before', 'after', 'actor', 'at', 'undone_at', 'turn_id'],
  worker_profiles: ['worker', 'profile'], // 工人名、工具档枚举
};

function rgFiles(dataDir: string, root: string, terms: string[]): Set<string> {
  if (!existsSync(join(dataDir, root))) return new Set();
  const args = ['--hidden', '--no-ignore', '--no-messages', '-F', '-a', '-l', '-0',
    ...terms.flatMap(term => ['-e', term]), '--', join(dataDir, root)];
  let output: string;
  try { output = execFileSync('rg', args, { encoding: 'utf8', env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, maxBuffer: 64 * 1024 * 1024, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 1) return new Set();
    throw new Error('forget_rg_failed', { cause: error });
  }
  return new Set(output.split('\0').filter(Boolean).map(file => slashed(relative(dataDir, file))));
}

/** 同一批词上次忘到一半断掉的那几份预览：原话和条目已经不在文件里了，它们的编号只剩这里记着。 */
export function unfinishedForgets(ledger: Ledger, terms: string[]): ForgetScope[] {
  const rows = ledger.db.prepare("SELECT terms_json,scope_json FROM forget_proposals WHERE status='failed' AND terms_json IS NOT NULL").all() as { terms_json: string; scope_json: string }[];
  return rows.filter(row => (JSON.parse(row.terms_json) as string[]).some(term => terms.includes(term))).map(row => JSON.parse(row.scope_json) as ForgetScope);
}

export function computeForgetScope(dataDir: string, ledger: Ledger, inputTerms: string[], heldout: string | null): ForgetScope {
  const terms = writtenForms(normalizeTerms(inputTerms)); const unfinished = unfinishedForgets(ledger, terms);
  const files = Object.fromEntries((['archive', 'memory', 'backups', 'logs', 'eval'] as const).map(root => [root, forgetFiles(dataDir, root)])) as Record<'archive' | 'memory' | 'backups' | 'logs' | 'eval', string[]>;
  const archive = files.archive.filter(f => f.endsWith('.jsonl')).flatMap(file => forgetLines(readFileSync(join(dataDir, file), 'utf8')).map((raw, i) => {
    let event: { event_id?: string; type?: string; src_event_ids?: string[] } = {};
    try { event = JSON.parse(raw) as typeof event; } catch { /* 半行也按原文匹配，不能漏删。 */ }
    return { file, line: i + 1, raw, event, selected: includes(raw, terms) };
  }));
  const ids = (lines: typeof archive) => lines.flatMap(l => typeof l.event?.event_id === 'string' ? [l.event.event_id] : []);
  // 只接已经删掉的：还在流水里的那次没动到，照这次的词重新选。
  const kept = new Set(ids(archive)); const events = new Set([...ids(archive.filter(l => l.selected)), ...unfinished.flatMap(s => s.event_ids).filter(id => !kept.has(id))]);
  // 记忆变更本身也可能成为后续记忆的来源，求闭包，避免整理链条残留。
  for (let changed = true; changed;) {
    changed = false;
    for (const row of archive) if (!row.selected && row.event?.type === 'memory_change' && intersect(row.event.src_event_ids, events)) {
      row.selected = true; changed = true; if (typeof row.event.event_id === 'string') events.add(row.event.event_id);
    }
  }
  const scope: ForgetScope = { archive_lines: [], memory_items: [], thread_cards: [], backups: [], ledger_rows: [], mandates: [], logs: [], files: [], event_ids: [...events].sort(), item_ids: [] };
  const references = forgetReferences(scope.event_ids);
  const line = (file: string, raw: string, index: number): Line => ({ file, line: index + 1, hash: forgetHash(raw), summary: raw.trimEnd() });
  scope.archive_lines = archive.filter(r => r.selected).map(r => ({ ...line(r.file, r.raw, r.line - 1), ...(typeof r.event?.event_id === 'string' && { event_id: r.event.event_id }) }));
  const documents = files.memory.filter(f => f.endsWith('.md')).map(file => ({ file, text: readFileSync(join(dataDir, file), 'utf8') }));
  for (const { file, text } of documents.filter(d => d.file.startsWith('memory/threads/'))) {
    let referenced = false;
    try {
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
      const header: unknown = frontmatter === undefined ? null : load(frontmatter);
      referenced = !!header && typeof header === 'object' && 'anchors' in header && intersect(header.anchors, events);
    } catch { /* YAML 损坏时仍检查正文来源；不能要求其他卡片字段完整才反查 anchors。 */ }
    for (const source of text.matchAll(/（来源\s+([^）]+)）/g)) if (intersect(source[1]?.split(/[、,\s]+/), events)) referenced = true;
    if (includes(text, terms) || referenced) scope.thread_cards.push({ file, hash: forgetHash(text), summary: text });
  }
  const removedCards = new Set(scope.thread_cards.map(c => c.file.slice('memory/'.length)));
  const rows = documents.filter(d => !d.file.startsWith('memory/threads/')).flatMap(({ file, text }) => {
    const items = new Map(parseMemory(text).items.map(i => [i.lineIndex, i]));
    return forgetLines(text).map((raw, index) => {
      const item = items.get(index);
      const directoryEntry = file === 'memory/MEMORY.md' && [...removedCards].some(card => raw.includes(card));
      return { file, raw, index, item, selected: includes(raw, terms) || intersect(item?.src, events) || directoryEntry };
    });
  });
  const keptItems = new Set(rows.map(r => r.item?.id));
  // 被删的那条取代过的旧说法一起删：留着就指向一条不存在的，哪里都看不见，也再没有人能忘掉它。
  const goneItems = new Set(rows.filter(r => r.selected).map(r => r.item?.id));
  for (let size = -1; size !== goneItems.size;) {
    size = goneItems.size;
    for (const row of rows) if (row.item?.supersededBy && goneItems.has(row.item.supersededBy)) { row.selected = true; goneItems.add(row.item.id); }
  }
  scope.memory_items = rows.filter(r => r.selected).map(r => ({ ...line(r.file, r.raw, r.index), ...(r.item?.id && { item_id: r.item.id }) }));
  // 改历史是对所有文件一起换；仓库经验的编号每个文件各从 rn1 数起，拿它去换会删掉别的仓库的。
  const unique = (s: ForgetScope) => s.memory_items.flatMap(i => i.file.startsWith('memory/repos/') ? [] : i.item_id ?? []);
  scope.item_ids = [...new Set([...unique(scope), ...unfinished.flatMap(unique).filter(id => !keptItems.has(id))])];
  const backups = rgFiles(dataDir, 'backups', terms);
  // 元自己的快照（backups/<时间戳>/ 和没做完、没删完的）整套进范围：memory.bundle 是压缩的，rg 搜不到，
  // 不能靠命中判断；forget 成功后 core 立刻重做一份干净的（SPEC §5.8 "清不掉就删旧快照"）。
  const snapshotOf = (file: string) => { const top = file.split('/')[1] ?? ''; return file.split('/').length > 2 && (isSnapshotName(top) || isPartialSnapshot(top)) ? top : null; };
  const snapshots = new Map<string, string[]>();
  for (const file of files.backups) { const top = snapshotOf(file); if (top) snapshots.set(top, [...snapshots.get(top) ?? [], file]); }
  for (const [top, list] of [...snapshots].sort(([a], [b]) => a.localeCompare(b))) {
    const manifest = join(dataDir, 'backups', top, 'manifest.json');
    scope.backups.push({ file: `backups/${top}`, hash: forgetHash(existsSync(manifest) ? readFileSync(manifest) : JSON.stringify(list)), summary: `backups/${top}` });
  }
  // 备份也可能只有来源指针而没有关键词，不能让它恢复已撤回的派生物。
  scope.backups.push(...files.backups.filter(file => !snapshotOf(file) && file !== 'backups/.lock').flatMap(file => {
    const bytes = readFileSync(join(dataDir, file));
    return backups.has(file) || references(bytes.toString('utf8')) ? [{ file, hash: forgetHash(bytes), summary: file }] : [];
  }));
  for (const [table, columns] of Object.entries(FORGET_TEXT_COLUMNS)) {
    const rows = ledger.db.prepare(`SELECT rowid AS _rowid,${columns.map(c => `"${c}"`).join(',')} FROM "${table}" ORDER BY rowid`).all() as (Record<string, unknown> & { _rowid: number })[];
    for (const row of rows) {
      const selected = columns.filter(c => typeof row[c] === 'string' && (includes(row[c] as string, terms) || (table === 'consolidation_runs' || (table === 'plans' || table === 'recents' || table === 'schedules') && c === 'src_event_ids' || table === 'pulse_runs' && c === 'src_event_id' || table === 'taste_rules' && c === 'evidence') && references(row[c] as string)));
      if (selected.length) scope.ledger_rows.push({ table, rowid: row._rowid, columns: selected, hash: forgetHash(JSON.stringify(selected.map(c => row[c]))), summary: selected.map(c => `${c}: ${row[c] as string}`).join('\n') });
    }
  }
  const mandates = ledger.db.prepare('SELECT id,title,goal,mandate,acceptance,brief FROM tickets ORDER BY id').all() as { id: string; title: string; goal: string; mandate: string; acceptance: string | null; brief: string | null }[];
  for (const t of mandates) {
    let refs: unknown; try { refs = (JSON.parse(t.mandate) as { src_event_ids?: unknown })?.src_event_ids; } catch { /* 老单或已忘掉的单没有引用。 */ }
    const past = t.brief ? (JSON.parse(t.brief) as { past?: { event_id: string }[] }).past?.map(w => w.event_id) : undefined;
    if (intersect(refs, events) || intersect(past, events) || includes(JSON.stringify([t.title, t.goal, t.mandate, t.acceptance, t.brief]), terms)) scope.mandates.push({ id: t.id, hash: forgetHash(JSON.stringify(t)), summary: t.title });
  }
  for (const file of files.logs) forgetLines(readFileSync(join(dataDir, file), 'utf8')).forEach((raw, i) => { if (includes(raw, terms)) scope.logs.push(line(file, raw, i)); });
  // 按字节找，二进制文件和题卡仓库里的明文也算命中；.jsonl 执行时只删命中的行，其余文件整个删。
  for (const path of [...files.eval.map(f => join(dataDir, f)), ...heldout ? walkFiles(heldout, false) : []]) {
    const bytes = readFileSync(path); if (!terms.some(t => bytes.includes(t))) continue;
    const file = path.startsWith(join(dataDir, 'eval/')) ? slashed(relative(dataDir, path)) : path;
    const summary = file.endsWith('.jsonl') ? forgetLines(bytes.toString('utf8')).filter(raw => includes(raw, terms)).join('').trimEnd() : file;
    scope.files.push({ file, hash: forgetHash(bytes), summary });
  }
  // 有仓库的票拷进来的图：票被忘掉、路径命中或字节命中，都删。
  const forgotten = new Set(scope.mandates.map(m => m.id));
  for (const path of walkFiles(picturesDir(dataDir), false)) {
    const file = slashed(relative(dataDir, path)); const bytes = readFileSync(path);
    if (forgotten.has(file.split('/')[1] ?? '') || includes(file, terms) || terms.some(t => bytes.includes(t))) scope.files.push({ file, hash: forgetHash(bytes), summary: file });
  }
  // 主人发来的附件：所属的话被忘掉、路径或文件名命中、或文件字节命中，都整个删；只管登记过的。
  const attachments = ledger.db.prepare('SELECT inbound_id,path,name FROM inbound_files ORDER BY rowid').all() as { inbound_id: string; path: string; name: string }[];
  // 内容命中交给 rg 扫一遍目录，不把每个附件都读进内存。
  const inboxHits = attachments.length ? rgFiles(dataDir, 'workspace/inbox', terms) : new Set<string>();
  for (const a of attachments) {
    if (!existsSync(a.path) || scope.files.some(f => f.file === a.path)) continue;
    if (events.has(a.inbound_id) || includes(`${a.path}\n${a.name}`, terms) || inboxHits.has(slashed(relative(dataDir, a.path)))) scope.files.push({ file: a.path, hash: forgetHash(readFileSync(a.path)), summary: a.path, attachment: true });
  }
  // 任务旧版的副本：票被选中的全删，其余的路径或内容命中才删。
  const doomed = new Set(scope.mandates.map(m => m.id)); const root = keptRoot(dataDir);
  const copies = walkFiles(root, false); const keptHits = copies.length ? rgFiles(dataDir, 'workspace/kept', terms) : new Set<string>();
  for (const path of copies) {
    const rel = slashed(relative(root, path));
    if (doomed.has(rel.split('/')[0] as string) || includes(rel, terms) || keptHits.has(slashed(relative(dataDir, path)))) scope.files.push({ file: path, hash: forgetHash(readFileSync(path)), summary: path, kept: true });
  }
  // 工具结果的全文：里面的 & < > 是转义过的，关键词也按转义后的样子再找一遍。
  const escaped = terms.map(t => dataBlock('', t).split('\n')[1] as string);
  for (const file of [...rgFiles(dataDir, 'workspace/results', [...new Set([...terms, ...escaped])])].sort()) {
    scope.files.push({ file, hash: forgetHash(readFileSync(join(dataDir, file))), summary: file });
  }
  return scope;
}

export function forgetCounts(scope: ForgetScope | ForgetCounts): ForgetCounts {
  return Object.fromEntries(['archive_lines', 'memory_items', 'thread_cards', 'backups', 'ledger_rows', 'mandates', 'logs', 'files'].map(k => {
    const value = scope[k as keyof ForgetCounts]; return [k, Array.isArray(value) ? value.length : value ?? 0];
  })) as ForgetCounts;
}
/** 忘掉会重写记忆的 git 历史，整理的提交号跟着变，按改写的对照表换上；那次整理留下的全忘了，提交就没了，不再给撤。 */
export function relinkConsolidations({ db }: Ledger, memory: { rewrittenCommits(): Map<string, string | null>; changesItems(commit: string): boolean }): void {
  const rewritten = memory.rewrittenCommits();
  const runs = db.prepare('SELECT id,commit_sha FROM consolidation_runs WHERE commit_sha IS NOT NULL').all() as { id: string; commit_sha: string }[];
  db.transaction(() => {
    for (const { id, commit_sha: old } of runs) {
      const now = rewritten.get(old);
      if (now === undefined || now === old) continue;
      // 只剩新开的小节名、目录里那一行，也算什么都没留下。
      const commit = now && memory.changesItems(now) ? now : null;
      db.prepare('UPDATE consolidation_runs SET commit_sha=? WHERE id=?').run(commit, id);
      if (commit) db.prepare("UPDATE learned SET artifact=? WHERE kind='memory_consolidated' AND artifact=?").run(`memory:${commit}`, `memory:${old}`);
      else db.prepare("UPDATE learned SET action=NULL WHERE kind='memory_consolidated' AND artifact=?").run(`memory:${old}`);
    }
  })();
}
/** 动过手的忘掉有几次。后台拿材料去问模型，等回话时这个数变了，答案里就可能带着刚忘掉的话，整个不要。 */
export const forgetsSoFar = ({ db }: Ledger) => db.prepare("SELECT COUNT(*) FROM forget_proposals WHERE status IN ('failed','executed')").pluck().get() as number;
export const forgetDigest = (terms: string[], scope: ForgetScope) => forgetHash(JSON.stringify({ terms: normalizeTerms(terms), scope }));

export function getForgetProposal(ledger: Ledger, id: string): ForgetProposal | undefined {
  const row = ledger.db.prepare('SELECT * FROM forget_proposals WHERE id=?').get(id) as Omit<ProposalBase, 'ledger'> & { status: ForgetProposal['status']; terms_json: string | null; scope_json: string } | undefined;
  if (!row) return;
  const { terms_json, scope_json, ...rest } = row;
  return { ...rest, ledger, terms: terms_json === null ? null : JSON.parse(terms_json) as string[], scope: JSON.parse(scope_json) as ForgetScope | ForgetCounts } as ForgetProposal;
}
export function freshForgetProposal(dataDir: string, heldout: string | null, proposal: ForgetProposal): ForgetScope {
  if (proposal.status !== 'pending' || !proposal.terms) throw new ForgetError('forget_preview_stale');
  const scope = computeForgetScope(dataDir, proposal.ledger, proposal.terms, heldout);
  if (forgetDigest(proposal.terms, scope) !== proposal.digest) throw new ForgetError('forget_preview_stale');
  return scope;
}

// 看板读预览时重算：propose_forget 之后同轮还会写回执、模型日志，生成时的范围必然过时。
// 变了就换 digest，旧 nonce 随之失效；读预览之后再变，签发/确认照旧报 stale。
export function refreshForgetProposal(dataDir: string, heldout: string | null, proposal: PendingForgetProposal): PendingForgetProposal {
  const scope = computeForgetScope(dataDir, proposal.ledger, proposal.terms, heldout); const digest = forgetDigest(proposal.terms, scope);
  if (digest === proposal.digest) return proposal;
  proposal.ledger.db.prepare("UPDATE forget_proposals SET scope_json=?,digest=? WHERE id=? AND status='pending'").run(JSON.stringify(scope), digest, proposal.id);
  return { ...proposal, scope, digest };
}

export function forgetPreview(proposal: PendingForgetProposal): ForgetPreview {
  const counts = forgetCounts(proposal.scope);
  const samples = Object.fromEntries((Object.keys(counts) as (keyof ForgetCounts)[]).map(key => [key, proposal.scope[key].slice(0, 5).map(row => {
    const clean: { summary: string; file?: string; line?: number; id?: string; event_id?: string } = { summary: [...redact(row.summary).text].slice(0, 240).join('') };
    for (const key of ['file', 'line', 'id', 'event_id'] as const) if (key in row) Object.assign(clean, { [key]: typeof row[key as keyof typeof row] === 'string' ? redact(String(row[key as keyof typeof row])).text : row[key as keyof typeof row] });
    return clean;
  })])) as ForgetPreview['samples'];
  return { proposal_id: proposal.id, counts, samples,
    boundary: `Time Machine 等外部备份、已经发给模型厂商的数据不在真删范围内；元自己的 backups/ 在范围内，下列备份和文件会被删除：${proposal.scope.backups.map(b => redact(b.file).text).join('、') || '无'}。评测数据、留出题、你发来的文件、任务旧版的副本和存下的工具结果里命中的也在范围内，评测的 .jsonl 只删命中的行，其余整个删：${proposal.scope.files.map(f => redact(f.file).text).join('、') || '无'}。线索卡命中原文、条目来源或 anchors 时整卡撤回。工人会话里提到的整份删掉，那几单之后不能接着做；工人做出来的文件和提交不删。` };
}
