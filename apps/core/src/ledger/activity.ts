import type { Assignment, WorkerActivity } from '@yuan/shared';
import type { Ledger } from './db.ts';

/** 工人真有动静的事件；元自己记的（核实、重试、拒绝）不算。巡检也用这份。 */
export const ACTIVE_KINDS = ['message_chunk', 'thought', 'tool_call', 'tool_result', 'plan', 'user_message_chunk', 'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'usage_update', 'notice', 'compaction_update', 'compaction_summary_chunk'] as const;
const active: ReadonlySet<string> = new Set(ACTIVE_KINDS);

export type ActivityRow = { kind: string; at: string; call: string | null; title: string | null; status: string | null; text: string | null };

/** 从一轮的事件推出它此刻在干什么。events 按先后排，可以只给最近一截。 */
export function foldActivity(startedAt: string, events: readonly ActivityRow[]): WorkerActivity & { call?: string } {
  const open = new Map<string, { title: string | null; at: string }>();
  let last = startedAt; let word: 'model' | 'think' | 'write' = 'model'; let verify: string | null = null;
  let upstream: string | null = null; let times = 0;
  for (const e of events) {
    if (e.kind === 'verifying') { verify = e.at; continue; }
    if (e.kind === 'upstream_retry') { upstream = e.text; times += 1; continue; }
    if (!active.has(e.kind)) continue;
    last = e.at; upstream = null; times = 0;
    if (e.kind === 'thought' || e.kind === 'message_chunk') {
      // 模型又开口了，前面的命令就过去了：Codex 偶尔不给「做完」的回执。
      open.clear(); word = e.kind === 'thought' ? 'think' : 'write';
    } else if ((e.kind === 'tool_call' || e.kind === 'tool_result') && e.call !== null) {
      word = 'model';
      if (e.status === 'completed' || e.status === 'failed') { open.delete(e.call); continue; }
      const was = open.get(e.call);
      if (was) was.title = e.title ?? was.title;
      else if (e.kind === 'tool_call' || e.status === 'in_progress') open.set(e.call, { title: e.title, at: e.at });
    }
  }
  const base = { last_active_at: last };
  if (verify !== null) return { doing: 'verify', since: verify, ...base };
  if (upstream !== null) return { doing: 'retry', upstream, times, ...base };
  const running = [...open].at(-1);
  if (running) return { doing: 'tool', since: running[1].at, call: running[0], ...(running[1].title !== null && { tool: running[1].title }), ...base };
  return { doing: word, ...base };
}

export function assignmentActivity(ledger: Ledger, a: Pick<Assignment, 'id' | 'started_at'>): WorkerActivity {
  // 一条命令刷几百行输出时，开头那条在这一截外面：下面按编号把它找回来。
  const rows = ledger.db.prepare(`SELECT kind,at,json_extract(payload,'$.toolCallId') AS call,json_extract(payload,'$.title') AS title,json_extract(payload,'$.status') AS status,
    CASE kind WHEN 'upstream_retry' THEN json_extract(payload,'$.text') END AS text FROM worker_events WHERE assignment_id=? ORDER BY id DESC LIMIT 200`).all(a.id) as ActivityRow[];
  const { call, ...activity } = foldActivity(a.started_at ?? new Date().toISOString(), rows.reverse());
  if (call === undefined || rows.length < 200) return activity;
  const first = ledger.db.prepare("SELECT at,json_extract(payload,'$.title') AS title FROM worker_events WHERE assignment_id=? AND kind='tool_call' AND json_extract(payload,'$.toolCallId')=? ORDER BY id LIMIT 1").get(a.id, call) as { at: string; title: string | null } | undefined;
  return first ? { ...activity, since: first.at, ...(activity.tool === undefined && first.title !== null && { tool: first.title }) } : activity;
}
