import { NON_WORK_TOOLS, turnEpisode } from '../episodes/episodes.ts';
import type { Ledger } from '../ledger/db.ts';
import { redact } from '../memory/redact.ts';

// 技能的来历只有两处：主人亲口说的，和元、工人真做过的动作。动作只取名字、参数和成败；
// 返回的内容不取，网页和文件里的话就进不了审查，也进不了技能。

export type Evidence = { owner: string; did: string };
/** 哪几件事；给了 turnId 再加上那一轮所在的对话最近一天的。 */
export type Scope = { episodes?: string[]; turnId?: string };

const DAY = 86_400_000;
const OWNER_CHARS = 6000;
const DID_LINES = 150;
const ARG_CHARS = 400;

const clip = (text: string, n: number) => [...text].slice(0, n).join('');
const flat = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();
const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');

type Step = { tool: string; verb: string; title: string; status: string; detail: string };
/** 步骤的 detail 是「参数、分隔线、返回」，只要分隔线前面的。 */
const argsOf = (s: Step) => s.detail.split('\n——\n')[0] ?? '';
const stepText = (s: Step) => s.tool === 'bash' ? clip(flat(argsOf(s)), ARG_CHARS) : s.tool.startsWith('mcp:') ? `${s.title} ${clip(flat(argsOf(s)), ARG_CHARS)}` : s.title;
const stepLine = (s: Step) => `${s.verb} ${stepText(s)}（${s.status === 'done' ? '成' : '败'}）`;

function scopeOf(ledger: Ledger, scope: Scope): { episodes: string[]; turns: string[] } {
  const { db } = ledger;
  const ids = (sql: string, ...args: unknown[]) => (db.prepare(sql).all(...args) as { id: string }[]).map((r) => r.id);
  const recent = scope.turnId ? ids(`SELECT t.id FROM turns t JOIN turns x ON x.id=? AND t.conv IS x.conv WHERE t.started_at>=?`, scope.turnId, new Date(Date.now() - DAY).toISOString()) : [];
  const turns = [...new Set([...recent, ...(scope.turnId ? [scope.turnId] : [])])];
  const episodes = [...new Set([...(scope.episodes ?? []), ...turns.flatMap((id) => turnEpisode(ledger, id) ?? [])])];
  return { episodes, turns: [...new Set([...turns, ...ids(`SELECT id FROM turns WHERE episode_id IN (${marks(episodes.length)})`, ...episodes)])] };
}

const stepsOf = (ledger: Ledger, turns: string[]): Step[] => (ledger.db.prepare(`SELECT s.tool,s.verb,s.title,s.status,s.detail FROM agent_steps s JOIN turns t ON t.id=s.turn_id
  WHERE s.turn_id IN (${marks(turns.length)}) AND s.status IN ('done','failed') ORDER BY t.started_at,s.seq`).all(...turns) as Step[]).filter((s) => !NON_WORK_TOOLS.has(s.tool));

/** 工人的动作：一次调用先后来几条更新，标题和成败都取最后一次报的。 */
function workerLines(ledger: Ledger, episodes: string[]): string[] {
  const rows = ledger.db.prepare(`SELECT e.assignment_id AS a,e.kind,e.payload FROM worker_events e JOIN assignments x ON x.id=e.assignment_id JOIN tickets t ON t.id=x.ticket_id
    WHERE t.episode_id IN (${marks(episodes.length)}) AND e.kind IN ('tool_call','tool_result') ORDER BY e.id`).all(...episodes) as { a: string; kind: string; payload: string }[];
  const calls = new Map<string, { title: string; input: string; status: string }>();
  for (const r of rows) {
    const p = JSON.parse(r.payload) as { toolCallId?: string; title?: string | null; status?: string | null; rawInput?: Record<string, unknown> };
    if (!p.toolCallId) continue;
    const call = calls.get(`${r.a}:${p.toolCallId}`) ?? { title: '', input: '', status: '' };
    const picked = ['command', 'file_path', 'path', 'url', 'query'].map((k) => p.rawInput?.[k]).find((v) => v !== undefined);
    calls.set(`${r.a}:${p.toolCallId}`, { title: p.title ?? call.title, input: picked === undefined ? call.input : typeof picked === 'string' ? picked : JSON.stringify(picked), status: p.status ?? call.status });
  }
  return [...calls.values()].map((c) => `工人 ${clip(flat(c.title), ARG_CHARS)}${c.input && !c.title.includes(c.input) ? ` ${clip(flat(c.input), ARG_CHARS)}` : ''}（${c.status === 'failed' ? '败' : '成'}）`);
}

export function skillEvidence(ledger: Ledger, scope: Scope): Evidence {
  const { episodes, turns } = scopeOf(ledger, scope);
  // 他建的定时任务也是他的话。
  const said = ledger.db.prepare(`SELECT body FROM inbound WHERE (source='chat' AND episode_id IN (${marks(episodes.length)})) OR (source IN ('chat','schedule') AND turn_id IN (${marks(turns.length)})) ORDER BY rowid`)
    .all(...episodes, ...turns) as { body: string }[];
  const did = [...stepsOf(ledger, turns).map(stepLine), ...workerLines(ledger, episodes)].slice(-DID_LINES);
  return { owner: redact([...said.map((r) => r.body).join('\n')].slice(-OWNER_CHARS).join('')).text, did: redact(did.join('\n')).text };
}

/** 这一轮所在的对话里，元最近读成过这个网址或文件没有。 */
export function readSource(ledger: Ledger, turnId: string, from: string): boolean {
  const bare = from.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  return bare !== '' && stepsOf(ledger, scopeOf(ledger, { turnId }).turns).some((s) => s.status === 'done' && `${s.title}\n${argsOf(s)}`.includes(bare));
}
