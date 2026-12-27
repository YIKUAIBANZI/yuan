import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { YuanTool } from './types.ts';
type Receipt<T> = { output: Awaited<ReturnType<YuanTool['execute']>>; state: T };

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
const uncertain = () => ({ content: [{ type: 'text' as const, text: '这次工具调用在中断前已开始，结果未确认。可能已生效，不再重复执行；请先核实结果。' }], details: { ok: false } });

const callKey = (name: string, json: string) => createHash('sha256').update(name + '\n' + json).digest('hex');
const counter = () => { const seen = new Map<string, number>(); return (key: string) => { const n = (seen.get(key) ?? 0) + 1; seen.set(key, n); return n; }; };

/**
 * 工具自己的幂等号：同一个规范调用（同工具、同参数、本 attempt 里第几次）得到同一个 op，和 brain_tool_calls 的 call_key/ordinal 一一对应。
 * 换模型接手时工具整套重建，按次数从 0 数会让接手者的新调用撞上前一个 attempt 的 op。
 */
export function callOps(turnId: string): (prefix: string, tool: string, args: unknown) => string {
  const next = counter();
  return (prefix, tool, args) => { const key = callKey(tool, JSON.stringify(canonical(args))); return `${prefix}:${turnId}:${key}:${next(key)}`; };
}

/** 工具先记开始再执行；成功结果原样复用。崩在外部动作和回执之间时，只能保留未知，不能重发。 */
export function replayTools<T>(db: Database.Database, turnId: string, tools: YuanTool[], capture: () => T): YuanTool[] {
  const next = counter();
  const earlier = new Map((db.prepare('SELECT call_key,MAX(ordinal) n FROM brain_tool_calls WHERE turn_id=? GROUP BY call_key').all(turnId) as { call_key: string; n: number }[]).map((r) => [r.call_key, r.n]));
  return tools.map((tool) => ({ ...tool, execute: async (id, args, ...rest) => {
    const json = JSON.stringify(canonical(args));
    const key = callKey(tool.name, json);
    const occurrence = next(key);
    // 接手者可能多问一次同一动作；旧调用用完后仍复用最后一份回执，不再发一次。
    const ordinal = Math.min(occurrence, earlier.get(key) ?? occurrence);
    const prior = db.prepare('SELECT result FROM brain_tool_calls WHERE turn_id=? AND call_key=? AND ordinal=?').get(turnId, key, ordinal) as { result: string | null } | undefined;
    if (prior) return prior.result === null ? uncertain() : (JSON.parse(prior.result) as Receipt<T>).output;
    db.prepare('INSERT INTO brain_tool_calls(turn_id,call_key,ordinal,tool,args) VALUES (?,?,?,?,?)').run(turnId, key, ordinal, tool.name, json);
    const result = await tool.execute(id, args, ...rest);
    db.prepare('UPDATE brain_tool_calls SET result=? WHERE turn_id=? AND call_key=? AND ordinal=?').run(JSON.stringify({ output: result, state: capture() } satisfies Receipt<T>), turnId, key, ordinal);
    return result;
  } }));
}

export function replayStates<T>(db: Database.Database, turnId: string): T[] {
  const rows = db.prepare('SELECT result FROM brain_tool_calls WHERE turn_id=? AND result IS NOT NULL ORDER BY rowid').all(turnId) as { result: string }[];
  return rows.map((r) => (JSON.parse(r.result) as Receipt<T>).state);
}

export function replayHistory(db: Database.Database, turnId: string): string | null {
  const rows = db.prepare('SELECT tool,args,result FROM brain_tool_calls WHERE turn_id=? ORDER BY rowid').all(turnId) as { tool: string; args: string; result: string | null }[];
  return rows.length ? JSON.stringify(rows.map((r) => ({ tool: r.tool, args: JSON.parse(r.args) as unknown,
    result: r.result === null ? '已开始，结果未确认，不能重复执行' : (JSON.parse(r.result) as Receipt<unknown>).output }))) : null;
}
