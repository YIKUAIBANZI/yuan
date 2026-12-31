// 派单前翻账本：哪几张旧票可能就是主人说的那件，各该怎么续。只查不写，续哪张由元判。
import { basename } from 'node:path';
import type { Ticket } from '@yuan/shared';
import { slashed } from '../platform/paths.ts';
import { REPO_DOC } from '../workers/deliverables.ts';
import type { Ledger } from './db.ts';
import { isPaused } from './pause.ts';
import { sessionForgotten } from './steers.ts';
import { Tickets, type ContinueFrom } from './tickets.ts';

export type Related = { ticket_id: string; title: string; project?: string; files: string[]; state: string; how: string };
export const FORGOTTEN = '[已忘掉]';
const MAX = 3;
const FILES_SHOWN = 6;
/** 同一个文件名在这么多个项目里都有，就认不出是哪件事（README、报告）。 */
const COMMON = 3;
const SAME_TITLE = 0.6;
const NEAR_TITLE = 0.3;

/** 工人在任务目录里装的依赖也登记成产物（numpy 自带 block.f），不是它交的东西。 */
const LIBRARY = /\/(?:node_modules|site-packages)\//;
const LATIN = /^[\p{Script=Latin}\p{N}]*$/u;
/** 认过的文件名从原文里抹掉，留这个记号。 */
const TAKEN = '\uFFFC';

const plain = (s: string): string => s.normalize('NFKC').toLowerCase();
export const norm = (s: string): string => plain(s).replace(/[^\p{L}\p{N}]+/gu, '');
/** 只留英文词，两头带空格：includes 一下就是整词匹配。 */
const words = (s: string): string => ` ${plain(s).replace(/[^\p{Script=Latin}\p{N}]+/gu, ' ').trim()} `;
/** 文件名里说得出是什么的那截；太短的认不出，给空串。 */
function stemOf(name: string): string {
  const stem = norm(name.replace(/\.[^.]+$/, '')).replace(/(?:version|ver|v|第)?\d[\d年月日号第期版稿周]*$/, '');
  return [...stem].length >= (LATIN.test(stem) ? 5 : 3) ? stem : '';
}
/** keys 任一个写在原文里就是点了名；word 是名字里的英文词，单独出现只算沾边。 */
type File = { name: string; stem: string; keys: string[]; word?: string };
function fileOf(name: string, stem = stemOf(name)): File {
  if (!stem || !LATIN.test(stem)) return { name, stem, keys: stem ? [stem] : [] };
  const full = plain(name);
  const cut = full.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}]*(?:(?:version|ver|v|第)?\d(?:\P{L}|[年月日号第期版稿周])*)?$/u, '');
  // 连着几段的（seoul-final-plan）省了日期和后缀也认；没后缀的单个词（pytest、Makefile）就是普通英文词，不算点名。
  const keys = /^[\p{L}\p{N}]+(?:[-_.]+[\p{L}\p{N}]+)+$/u.test(cut) ? [full, cut] : /\.[^.]+$/.test(full) ? [full] : [];
  return { name, stem, keys, word: words(cut) };
}
/** 在 plain 过的原文里找 key。flat 是 norm 过的原文，先粗筛：产物可能有几千个。 */
function pattern(flat: string, key: string): RegExp | undefined {
  const stem = norm(key);
  if (!flat.includes(stem)) return undefined;
  // 中文没有词界，照子串找，中间隔着标点也算。
  if (!LATIN.test(stem)) return new RegExp([...stem].join(`[^\\p{L}\\p{N}${TAKEN}]*`), 'gu');
  // half-block.jpg 不是 block.jpg；后面跟着版本号（planv2）还是它。
  const literal = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}]|[\\p{Script=Latin}\\p{N}${TAKEN}][-_.])${literal}(?=(?:version|ver|v)\\d|\\P{Script=Latin}|$)`, 'gu');
}
function bigrams(normed: string): Set<string> {
  const chars = [...normed];
  return new Set(chars.length < 2 ? chars : chars.slice(1).map((c, i) => `${chars[i]}${c}`));
}
const shared = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n; };
const dice = (a: Set<string>, b: Set<string>) => a.size + b.size === 0 ? 0 : 2 * shared(a, b) / (a.size + b.size);

type Row = Pick<Ticket, 'id' | 'title' | 'goal' | 'status' | 'outcome' | 'mandate' | 'updated_at' | 'accepted_at' | 'branch_discarded_at'> & { bot_id: string | null; conv: string | null };
type Mandate = { src_event_ids?: string[]; repo?: string | null; project_dir?: string; task_dir?: string; for_ticket?: string; collaboration?: object; continue_from?: ContinueFrom; hand?: { outputs: { path: string }[] } };
type Old = Row & { m: Mandate; dir?: string; project?: string; files: File[] };

/** 单独交给专岗的活没有交接单，它交的文件记在交回元的那条来话里。 */
export function botFiles(ledger: Ledger, id?: string): Map<string, string[]> {
  const rows = ledger.db.prepare(`SELECT i.ticket_id AS id,json_extract(i.body,'$.files') AS files FROM tickets t JOIN inbound i ON i.ticket_id=t.id AND i.source='bot' WHERE t.bot_id IS NOT NULL ${id === undefined ? '' : 'AND t.id=?'} ORDER BY i.rowid`)
    .all(...id === undefined ? [] : [id]) as { id: string; files: string | null }[];
  return new Map(rows.flatMap((r) => r.files === null ? [] : [[r.id, JSON.parse(r.files) as string[]] as const]));
}

/** 全部旧票和各自交过的文件，一次取齐。专岗派的工人票归它那件活，不单独算。 */
function oldTickets(ledger: Ledger): { all: Old[]; common: Set<string> } {
  const rows = ledger.db.prepare('SELECT id,title,goal,status,outcome,mandate,updated_at,accepted_at,branch_discarded_at,bot_id,conv FROM tickets WHERE title<>? ORDER BY rowid').all(FORGOTTEN) as Row[];
  const byId = new Map<string, Old>();
  for (const row of rows) {
    const m = JSON.parse(row.mandate) as Mandate;
    if (m.for_ticket !== undefined || m.collaboration !== undefined) continue;
    const dir = m.project_dir ?? m.task_dir;
    byId.set(row.id, { ...row, m, files: [], ...(dir !== undefined && { dir, project: basename(dir) }) });
  }
  const claims = (ledger.db.prepare('SELECT ticket_id AS id,path,name,created_at AS at FROM agent_files WHERE ticket_id IS NOT NULL ORDER BY rowid').all() as { id: string; path: string; name: string; at: string }[]);
  const bots = [...byId.values()].filter((t) => t.bot_id !== null);
  const solo = bots.length ? botFiles(ledger) : new Map<string, string[]>();
  for (const t of bots) for (const path of t.m.hand?.outputs.map((o) => o.path) ?? solo.get(t.id) ?? []) claims.push({ id: t.id, path, name: basename(path), at: t.updated_at });
  // 同一个文件几张票都交过：归最近交它的那张。
  const last = new Map<string, (typeof claims)[number]>();
  for (const c of claims) if (byId.has(c.id) && !LIBRARY.test(slashed(c.path)) && c.at >= (last.get(c.path)?.at ?? '')) last.set(c.path, c);
  const places = new Map<string, Set<string>>();
  for (const c of last.values()) {
    const t = byId.get(c.id) as Old; const stem = REPO_DOC.test(c.name) ? '' : stemOf(c.name);
    t.files.push(fileOf(c.name, stem));
    if (stem) places.set(stem, (places.get(stem) ?? new Set()).add(t.dir ?? t.id));
  }
  // 被接手的不再续它；不带仓库、接着做的那单已经把它的文件都接过去的也一样。
  const next = new Set<string>();
  for (const t of byId.values()) {
    const from = t.m.continue_from;
    if (from && (from.worker !== undefined || (t.m.repo === null && !(t.status === 'ended' && t.outcome !== 'done') && !byId.get(from.ticket_id)?.files.length))) next.add(from.ticket_id);
  }
  return { all: [...byId.values()].filter((t) => !next.has(t.id) && t.branch_discarded_at === null), common: new Set([...places].filter(([, dirs]) => dirs.size >= COMMON).map(([stem]) => stem)) };
}

function stateOf(ledger: Ledger, t: Old): string {
  if (t.status === 'waiting_user') return isPaused(t, new Tickets(ledger).latest(t.id)) ? '暂停' : '等你处理';
  if (t.status !== 'ended') return '在做';
  return t.outcome === 'done' ? t.accepted_at === null ? '待验收' : '已验收' : t.outcome === 'cancelled' ? '停了' : '没做成';
}
function howTo(ledger: Ledger, t: Old): string {
  if (t.bot_id !== null) return t.status === 'ended' ? `接着改用 assign_bot，continue_from 填 ${t.id}` : `还没做完，补话用 steer_bot，ticket 填 ${t.id}`;
  if (t.status !== 'ended') return `还没做完，补话用 steer_task，ticket_id 填 ${t.id}`;
  if (t.outcome === 'failed' || t.outcome === 'cancelled') return `接着做用 takeover_task，ticket_id 填 ${t.id}`;
  if (t.outcome !== 'done' || sessionForgotten(ledger, t.id)) return `原工人续不上了，接着改用 dispatch_task，continue_from 填 ${t.id}`;
  return `接着改用 steer_task，ticket_id 填 ${t.id}；要换工人才用 dispatch_task，continue_from 填 ${t.id}`;
}
const show = (ledger: Ledger, t: Old, hit: (f: File) => boolean = () => false): Related => ({ ticket_id: t.id, title: t.title, ...(t.m.repo ? {} : t.project !== undefined && { project: t.project }),
  files: [...t.files.filter(hit), ...t.files.filter((f) => !hit(f))].slice(0, FILES_SHOWN).map((f) => f.name), state: stateOf(ledger, t), how: howTo(ledger, t) });
const newest = (a: Old, b: Old) => b.updated_at.localeCompare(a.updated_at);

/** 可能就是主人说的那件的旧票，最多三张。conv 是专岗自己那条对话：只看它在那里派的。 */
export function relatedTickets(ledger: Ledger, o: { text: string; title: string; repo: string | null; srcEventIds: readonly string[]; conv?: string | undefined }): Related[] {
  const { all, common } = oldTickets(ledger);
  const text = plain(o.text); const flat = norm(o.text); const said = words(o.text); const title = bigrams(norm(o.title)); const src = new Set(o.srcEventIds);
  const named = (f: File) => !common.has(f.stem) && f.keys.some((k) => pattern(flat, k)?.test(text));
  const touched = (f: File) => f.word !== undefined && !common.has(f.stem) && said.includes(f.word);
  return all.flatMap((t) => {
    // 同一句话派出去的是几个工人对比，不是旧任务。
    if ((t.m.repo ?? null) !== o.repo || (o.conv !== undefined && t.conv !== o.conv) || t.m.src_event_ids?.some((id) => src.has(id))) return [];
    const near = dice(title, bigrams(norm(t.title)));
    const file = o.repo === null && t.files.some(named);
    const name = norm(t.project ?? '');
    const project = o.repo === null && name !== '' && (LATIN.test(name) ? said.includes(words(t.project ?? '')) : flat.includes(name));
    return file || near >= SAME_TITLE || (near >= NEAR_TITLE && (project || (o.repo === null && t.files.some(touched)))) ? [{ t, rank: file ? project ? 2 : 1 : 0 }] : [];
  }).sort((a, b) => b.rank - a.rank || Number(a.t.status === 'ended') - Number(b.t.status === 'ended') || newest(a.t, b.t)).slice(0, MAX).map(({ t }) => show(ledger, t, (f) => named(f) || touched(f)));
}

/** 主人点名的文件是别的票交的、不是 target 交的：是哪个文件、哪几张票。 */
export function namedElsewhere(ledger: Ledger, o: { text: string; target: string; conv?: string | undefined }): { file: string; others: Related[] } | undefined {
  const { all, common } = oldTickets(ledger);
  const own = (ledger.db.prepare('SELECT name FROM agent_files WHERE ticket_id=?').pluck().all(o.target) as string[]).map((name) => fileOf(name));
  const others = all.filter((t) => t.id !== o.target && !t.m.repo && (o.conv === undefined || t.conv === o.conv));
  // 先认长的：说「耳机竞品表」时，不算也点了「竞品表」。
  let text = plain(o.text); const flat = norm(o.text); const hits = new Set<string>();
  const files = [...own, ...others.flatMap((t) => t.files.filter((f) => !common.has(f.stem)))];
  for (const key of [...new Set(files.flatMap((f) => f.keys))].sort((a, b) => b.length - a.length)) {
    const re = pattern(flat, key); const rest = re ? text.replace(re, TAKEN) : text;
    if (rest !== text) { hits.add(key); text = rest; }
  }
  const hit = (f: File) => f.keys.some((k) => hits.has(k));
  // 自己的文件放宽：剩下的话里有它的一个英文词就算提到了。
  const said = words(text);
  if (own.some((f) => hit(f) || (f.word !== undefined && said.includes(f.word)))) return undefined;
  const found = others.filter((t) => t.files.some(hit)).sort(newest).slice(0, MAX);
  const file = found[0]?.files.find(hit);
  return file && { file: file.name, others: found.map((t) => show(ledger, t, hit)) };
}

/** 按成品名、项目名或那件事的说法找旧票，沾得上的都给，最像的在前。 */
export function searchTickets(ledger: Ledger, query: string, limit: number): Related[] {
  const words = query.split(/[^\p{L}\p{N}]+/u).map(norm).filter(Boolean);
  const wanted = new Set(words.flatMap((w) => [...bigrams(w)]));
  if (!wanted.size) return [];
  const cover = (parts: string[]) => { const body = parts.map(norm).join(' '); return [...wanted].filter((g) => body.includes(g)).length / wanted.size; };
  return oldTickets(ledger).all.map((t) => { const names = [t.title, t.project ?? '', ...t.files.map((f) => f.name)]; return { t, all: cover([...names, t.goal]), names: cover(names) }; })
    .filter((x) => x.all >= 0.5).sort((a, b) => b.names + b.all - a.names - a.all || newest(a.t, b.t)).slice(0, limit).map(({ t }) => show(ledger, t));
}
