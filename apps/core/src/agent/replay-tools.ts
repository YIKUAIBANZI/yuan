import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { estimateTokens } from '../memory/inject.ts';
import { resultText } from './brain/cli.ts';
import { NotRun, type YuanTool } from './types.ts';
// 内置工具里可以放心再跑的：只读的，和重写一遍结果一样的写文件。
const REPEATABLE = new Set(['read_file', 'write_file', 'read_memory', 'recall', 'list_tasks', 'list_worker_tools', 'get_task', 'get_quota', 'web_search', 'web_fetch', 'list_waits', 'list_learned', 'list_origins', 'read_activity', 'skill', 'track_external_ai']);
type Receipt<T> = { output: Awaited<ReturnType<YuanTool['execute']>>; state: T };

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
const uncertain = () => ({ content: [{ type: 'text' as const, text: '这次工具调用在中断前已开始，结果未确认。可能已生效，不再重复执行；先核实结果，核实不了就问主人，等他回话。' }], details: { ok: false } });

// 报了错不等于没做成：可能是做完了回执没回来。
const threw = (error: unknown) => ({ content: [{ type: 'text' as const, text: `这次工具调用报了错，结果未确认。可能已生效，不再重复执行；先核实结果。\n报错原文：${error instanceof Error ? error.message : String(error)}` }], details: { ok: false, threw: true } });
const refused = (error: NotRun) => ({ content: [{ type: 'text' as const, text: `没有执行：${error.message}` }], details: { ok: false } });
const AGAIN = '以上是主人后来说话之前那次的结果，这次没有再做。他后来的话确实要再做一次、或要看现在的结果，就原样再调一次。';

const callKey = (name: string, json: string) => createHash('sha256').update(name + '\n' + json).digest('hex');

/** 主人又说了话（重开这一轮，或插进正在跑的这一轮）：之前的回执只留给元看，不再直接顶替新的调用（见 replayTools）。次序取负记着，后面的接着往下编，操作号才不撞。 */
export function retireReceipts(db: Database.Database, turnId: string): void {
  db.prepare('UPDATE brain_tool_calls SET ordinal=-ordinal WHERE turn_id=? AND ordinal>0').run(turnId);
}
const retired = (db: Database.Database, turnId: string, key: string) =>
  (db.prepare('SELECT COALESCE(-MIN(ordinal),0) n FROM brain_tool_calls WHERE turn_id=? AND call_key=? AND ordinal<0').get(turnId, key) as { n: number }).n;
/** 接在作废的后面数。主人会在一次 attempt 中间插话，所以每次现查作废到哪、从那里重新数。undo 把最后数的那次退回去；后面已经又数过就不退，返回 false。 */
const counter = (seen = new Map<string, number>()) => ({
  next: (key: string, base: number) => { const at = `${key}:${base}`; const n = (seen.get(at) ?? 0) + 1; seen.set(at, n); return base + n; },
  undo: (key: string, base: number, n: number) => { const at = `${key}:${base}`; if (seen.get(at) !== n - base) return false; seen.set(at, n - base - 1); return true; },
});

/**
 * 工具自己的幂等号：同一个规范调用（同工具、同参数、本 attempt 里第几次）得到同一个 op，和 brain_tool_calls 的 call_key/ordinal 一一对应。
 * 换模型接手时工具整套重建，按次数从 0 数会让接手者的新调用撞上前一个 attempt 的 op。
 */
export function callOps(turnId: string, db?: Database.Database): (prefix: string, tool: string, args: unknown) => string {
  const { next } = counter();
  return (prefix, tool, args) => { const key = callKey(tool, JSON.stringify(canonical(args))); return `${prefix}:${turnId}:${key}:${next(key, db ? retired(db, turnId, key) : 0)}`; };
}

/** 工具先记开始再执行；结果原样复用。崩在外部动作和回执之间时，只能保留未知，不能重发：
 *  主人说了别的话也不放行，他答过「要不要再发」是新的一轮，自然放行。
 *  动手之前就拒了的（NotRun）不占次序：记录留给元看，之后同样的调用当没调过。
 *  结果知道、但可能往外发或报过错的，主人说了话以后先把那次的结果给元看，它认定要再做、再调一次才做：主人那句也可能只是「在吗」。 */
export function replayTools<T>(db: Database.Database, turnId: string, tools: YuanTool[], capture: () => T): YuanTool[] {
  const { next, undo } = counter();
  const told = new Set<string>();
  const earlier = new Map((db.prepare('SELECT call_key,MAX(ABS(ordinal)) n FROM brain_tool_calls WHERE turn_id=? GROUP BY call_key').all(turnId) as { call_key: string; n: number }[]).map((r) => [r.call_key, r.n]));
  const done = db.prepare('SELECT result FROM brain_tool_calls WHERE turn_id=? AND call_key=? AND ordinal<0 ORDER BY ordinal');
  return tools.map((tool) => ({ ...tool, execute: async (id, args, ...rest) => {
    const json = JSON.stringify(canonical(args));
    const key = callKey(tool.name, json);
    const base = retired(db, turnId, key);
    const before = earlier.get(key) ?? 0;
    const repeatable = tool.repeatable?.(args);
    if (before > 0 && before <= base && !(repeatable ?? REPEATABLE.has(tool.name))) {
      const past = (done.all(turnId, key) as { result: string | null }[]).map((r) => r.result === null ? null : (JSON.parse(r.result) as Receipt<T>).output);
      const mark = (name: 'unknown' | 'threw') => past.some((o) => (o?.details as Record<string, unknown> | undefined)?.[name] === true);
      if (past.includes(null) || mark('unknown')) return uncertain();
      const last = past[0];
      if (last && !told.has(key) && (repeatable === false || mark('threw'))) {
        told.add(key);
        return { ...last, content: [...last.content, { type: 'text' as const, text: AGAIN }] };
      }
    }
    const occurrence = next(key, base);
    // 接手者可能多问一次同一动作；旧调用用完后仍复用最后一份回执，不再发一次。
    const ordinal = before > base ? Math.min(occurrence, before) : occurrence;
    const prior = db.prepare('SELECT result FROM brain_tool_calls WHERE turn_id=? AND call_key=? AND ordinal=?').get(turnId, key, ordinal) as { result: string | null } | undefined;
    if (prior) return prior.result === null ? uncertain() : (JSON.parse(prior.result) as Receipt<T>).output;
    const row = db.prepare('INSERT INTO brain_tool_calls(turn_id,call_key,ordinal,tool,args) VALUES (?,?,?,?,?)').run(turnId, key, ordinal, tool.name, json).lastInsertRowid;
    // 按行号写回：跑着的时候主人插话，次序会变成负的。
    const save = (output: Receipt<T>['output']) => db.prepare('UPDATE brain_tool_calls SET result=? WHERE rowid=?').run(JSON.stringify({ output, state: capture() } satisfies Receipt<T>), row);
    let result: Receipt<T>['output'];
    try { result = await tool.execute(id, args, ...rest); } catch (error) {
      save(error instanceof NotRun ? refused(error) : threw(error));
      if (error instanceof NotRun && undo(key, base, occurrence)) db.prepare('UPDATE brain_tool_calls SET call_key=? WHERE rowid=?').run(`refused:${row}`, row);
      throw error;
    }
    save(result);
    return result;
  } }));
}

export function replayStates<T>(db: Database.Database, turnId: string): T[] {
  const rows = db.prepare('SELECT result FROM brain_tool_calls WHERE turn_id=? AND result IS NOT NULL ORDER BY rowid').all(turnId) as { result: string }[];
  return rows.map((r) => (JSON.parse(r.result) as Receipt<T>).state);
}

const ITEM_CHARS = 1500;
const HISTORY_TOKENS = 20_000;
const clip = (text: string) => { const c = [...text]; return c.length > ITEM_CHARS ? `${c.slice(0, ITEM_CHARS).join('')}…（截断，原有 ${c.length} 字）` : text; };
const brief = (output: Receipt<unknown>['output']) => {
  const images = output.content.filter((c) => c.type === 'image').length;
  return [clip(resultText(output)), images ? `（有 ${images} 张图，略）` : ''].filter(Boolean).join('\n');
};

/** 给接手者看的本轮工具记录。截图和长结果原样带上能有上百万 token，所以每条截短、总量封顶；超了先省最早的结果，做过什么一条不少。 */
export function replayHistory(db: Database.Database, turnId: string): string | null {
  const rows = db.prepare('SELECT tool,args,result FROM brain_tool_calls WHERE turn_id=? ORDER BY rowid').all(turnId) as { tool: string; args: string; result: string | null }[];
  if (!rows.length) return null;
  const calls = rows.map((r) => {
    const output = r.result === null ? null : (JSON.parse(r.result) as Receipt<unknown>).output;
    const mark = output?.details as Record<string, unknown> | undefined;
    const args = clip(r.args);
    return { unsure: output === null || mark?.unknown === true || mark?.threw === true,
      call: { tool: r.tool, args: args === r.args ? JSON.parse(args) as unknown : args, result: output === null ? '已开始，结果未确认' : brief(output) } };
  });
  const size = (call: unknown) => estimateTokens(JSON.stringify(call));
  let total = calls.reduce((n, c) => n + size(c.call), 0);
  for (const { unsure, call } of calls) {
    if (total <= HISTORY_TOKENS) break;
    // 没确认做没做成的留着原话，接手的才知道要先核实。
    if (unsure) continue;
    total -= size(call); call.result = '结果略，已执行过'; total += size(call);
  }
  return JSON.stringify(calls.map((c) => c.call));
}
