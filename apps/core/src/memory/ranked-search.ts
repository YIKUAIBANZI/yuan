// 元翻旧事用的搜索：一次给几种说法，按相关度排。看板搜消息要的是字面匹配、新的在前，走 search-index.ts。
import { basename } from 'node:path';
import type { Ledger } from '../ledger/db.ts';
import { syncArchiveIndex } from './search-index.ts';

export type Talk = { event_id: string; conv: string; actor: string; type: string; at: string; ms: number; shown: number; text: string };
export type Task = { id: string; title: string; goal: string; status: string; outcome: string | null; at: string; project: string };
/** weight：这一类话本身多可信；1 是不加不减。 */
type Doc<T> = { row: T; text: string; ms: number; weight: number };
export type Ranked<T> = { row: T; score: number; /** 命中最集中的那一段从第几个字开始（UTF-16）。 */ from: number };

// 长汇报什么词都沾一点，按段比才不会总排在前面。
const PASSAGE = 300;
const HAN = /^\p{Script=Han}{3,}$/u;

/** 「浏览器提示词」这种连写的，原话里多半是拆开说的：整个词算足分，拆成两字一组的算小半分。带引号的整句匹配，不拆。 */
export function searchTerms(query: string): { text: string; weight: number }[] {
  const words = [...query.matchAll(/"([^"]+)"|[^\s"]+/g)].map((m) => ({ quoted: m[1] !== undefined, text: (m[1] ?? m[0]).toLowerCase() }));
  const terms = new Map<string, number>();
  const add = (text: string, weight: number) => { if (weight > (terms.get(text) ?? 0)) terms.set(text, weight); };
  for (const { quoted, text } of words) {
    add(text, 1);
    if (quoted || !HAN.test(text)) continue;
    const chars = [...text];
    for (let i = 1; i < chars.length; i++) add(`${chars[i - 1]}${chars[i]}`, 0.3);
  }
  return [...terms].map(([text, weight]) => ({ text, weight }));
}

function positions(text: string, term: string): number[] {
  const at: number[] = [];
  for (let i = text.indexOf(term); i >= 0 && at.length < 50; i = text.indexOf(term, i + term.length)) at.push(i);
  return at;
}

/** 词越少见越值钱；同一段里命中的不同词越多，分越高。分一样的新的在前。 */
export function rank<T>(docs: Doc<T>[], query: string, limit: number): Ranked<T>[] {
  const terms = searchTerms(query);
  const hits = docs.map((d) => { const text = d.text.toLowerCase(); return terms.map((t) => positions(text, t.text)); });
  const worth = terms.map((t, j) => t.weight * Math.log(1 + docs.length / (1 + hits.filter((h) => h[j]?.length).length)));
  const scored = docs.flatMap((doc, i) => {
    const found = (hits[i] as number[][]).flatMap((at, j) => at.map((p) => ({ p, j }))).sort((a, b) => a.p - b.p);
    let best = 0; let from = 0;
    for (let start = 0; start < found.length; start++) {
      const first = (found[start] as { p: number }).p; const seen = new Set<number>(); let score = 0;
      for (let k = start; k < found.length && (found[k] as { p: number }).p < first + PASSAGE; k++) {
        const { j } = found[k] as { j: number };
        if (!seen.has(j)) { seen.add(j); score += worth[j] as number; }
      }
      if (score > best) { best = score; from = first; }
    }
    return best > 0 ? [{ row: doc.row, ms: doc.ms, score: best * doc.weight, from }] : [];
  });
  return scored.sort((a, b) => b.score - a.score || b.ms - a.ms).slice(0, limit).map(({ row, score, from }) => ({ row, score, from }));
}

export type Span = { since?: number | undefined; until?: number | undefined };
const within = ({ since = -Infinity, until = Infinity }: Span) => (ms: number) => ms >= since && ms < until;

/** 聊过的话。said 判是不是主人亲口说的；他说的话和元回他的话优先，定时提示词、工具摘要靠后。 */
export function searchTalk(ledger: Ledger, query: string, limit: number, o: Span & { said: (id: string) => boolean; only?: (id: string) => boolean }): Ranked<Talk>[] {
  syncArchiveIndex(ledger);
  const rows = ledger.db.prepare('SELECT event_id,conv,actor,type,at,ms,shown,text FROM archive_index').all() as Talk[];
  const inSpan = within(o);
  return rank(rows.filter((r) => inSpan(r.ms) && (o.only?.(r.event_id) ?? true)).map((row) => ({ row, text: row.text, ms: row.ms,
    weight: o.said(row.event_id) ? 1.3 : row.type === 'assistant_message' ? 1 : row.type === 'task_event' ? 0.9 : 0.5 })), query, limit);
}

/** 同一条对话里紧挨着的上一句和下一句：「就第二个吧」单看不知道在说什么。 */
export function neighbours(ledger: Ledger, t: Talk): { before?: Talk; after?: Talk } {
  const near = (op: '<' | '>', order: 'DESC' | 'ASC') => ledger.db.prepare(`SELECT event_id,conv,actor,type,at,ms,shown,text FROM archive_index
    WHERE conv=? AND shown=1 AND (ms,event_id) ${op} (?,?) ORDER BY ms ${order},event_id ${order} LIMIT 1`).get(t.conv, t.ms, t.event_id) as Talk | undefined;
  const before = near('<', 'DESC'); const after = near('>', 'ASC');
  return { ...(before && { before }), ...(after && { after }) };
}

/** 派过的活：标题、目标、项目名里找。 */
export function searchTasks(ledger: Ledger, query: string, limit: number, span: Span): Ranked<Task>[] {
  const rows = ledger.db.prepare(`SELECT id,title,goal,status,outcome,created_at AS at,COALESCE(json_extract(mandate,'$.repo'),json_extract(mandate,'$.project_dir'),json_extract(mandate,'$.task_dir'),'') AS dir
    FROM tickets WHERE title<>'[已忘掉]'`).all() as (Omit<Task, 'project'> & { dir: string })[];
  const inSpan = within(span);
  return rank(rows.flatMap(({ dir, ...t }) => {
    const ms = Date.parse(t.at); const row = { ...t, project: basename(dir) };
    return inSpan(ms) ? [{ row, text: `${t.title}\n${row.project}\n${t.goal}`, ms, weight: 1 }] : [];
  }), query, limit);
}
