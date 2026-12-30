import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { ALREADY, isVia, MAIN_CONV, type AgentFile, type AgentStep, type AssistantMessage, type ChannelSendPayload, type CoreEvent, type Via } from '@yuan/shared';
import type { EffectInput, Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { taskFileEffects } from '../workers/task-dir.ts';
import { markFile } from '../feedback/index.ts';
import { imageSize } from './image-size.ts';
import { describeStep, stepTool } from './steps.ts';
import type { StepLookups } from './steps.ts';
import type { TurnOutcome, TurnSource } from './types.ts';

// 一轮在账本里的样子：turns 行、步骤行、文件卡。只有 core 写，看板经 /api/messages 和 SSE 读。

/** 发往渠道的一条话；看板（web）自己从流水读，不入 outbox。 */
export function channelSend(via: Via, op: string, p: Omit<ChannelSendPayload, 'via'>): EffectInput[] {
  return via === 'web' ? [] : [{ op, kind: 'channel_send', payload: { via, ...p } satisfies ChannelSendPayload }];
}

/** bot 的定时轮另署名落在主线的那句，按原轮号定轮号：崩在两句之间时重放按它找回。 */
export const relayTurnId = (turnId: string) => `relay-${turnId}`;

/**
 * 回复进账本时同一事务入队的渠道发送：这句话（另署名转到主线时由转的那句发）和这批交来的产物文件。
 * 正常发布和启动重放都走这里；op 只由轮号定，谁先入队都只发一次。
 */
export function replyEffects(ledger: Ledger, event: AssistantMessage, o: { inboundIds: string[]; files: string[]; relayed?: AssistantMessage | undefined }): EffectInput[] {
  const turnId = event.turn_id;
  const via = isVia(event.channel) ? event.channel : 'web';
  return [
    ...channelSend(o.relayed ? 'web' : via, `send:${turnId}`, { text: event.text, files: o.files, proactive: event.proactive === true, turn_id: turnId, ...(event.reaction_to !== undefined && { react_to: event.reaction_to }) }),
    ...(o.relayed ? channelSend(isVia(o.relayed.channel) ? o.relayed.channel : 'web', `send:${turnId}`, { text: o.relayed.text, files: o.files, proactive: true, turn_id: turnId }) : []),
    ...taskFileEffects(ledger, o.inboundIds, turnId),
  ];
}

export function openTurn(ledger: Ledger, t: { id: string; via: Via; source: TurnSource; at: string }): void {
  // 失败后同一个 turnId 会重开（失败的批等新话来了再排回最前面）。
  ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES (?,?,?,'running',?) ON CONFLICT(id) DO UPDATE SET status='running',ended_at=NULL,via=excluded.via,source=excluded.source")
    .run(t.id, t.via, t.source, t.at);
}

export function endTurn(ledger: Ledger, id: string, status: TurnOutcome, at: string): void {
  ledger.db.prepare('UPDATE turns SET status=?,ended_at=? WHERE id=?').run(status, at, id);
}

/** 停或被打断时，还在跑的步骤一律记失败；返回改过的行，好推给看板。 */
export function failRunningSteps(ledger: Ledger, turnId: string, at: string): AgentStep[] {
  const rows = ledger.db.prepare("SELECT * FROM agent_steps WHERE turn_id=? AND status='running' ORDER BY seq").all(turnId) as AgentStep[];
  ledger.db.prepare("UPDATE agent_steps SET status='failed',ended_at=? WHERE turn_id=? AND status='running'").run(at, turnId);
  return rows.map((s) => ({ ...s, status: 'failed', ended_at: at }));
}

export type ToolResult = { content?: { type: string; text?: string }[]; details?: unknown } | undefined;
const resultText = (r: ToolResult) => (r?.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n');
const detailsOf = (r: ToolResult) => (r?.details ?? {}) as { ok?: unknown; already?: unknown };
// 目标本来就已经成立的不算失败，哪怕工具回的是 ok:false。
const alreadyResult = (r: ToolResult, isError: boolean) => !isError && detailsOf(r).already === true;
const failedResult = (r: ToolResult, isError: boolean) => isError || (detailsOf(r).ok === false && !alreadyResult(r, isError));

/** 一轮的步骤行：seq 跨 attempt、跨重开接着编。 */
export class StepLog {
  private seq: number;
  private readonly open = new Map<string, AgentStep & { args: unknown }>();
  private readonly ledger: Ledger; private readonly turnId: string; private readonly emit: (e: CoreEvent) => void;
  private readonly lookups: StepLookups; private readonly now: () => Date;
  constructor(ledger: Ledger, turnId: string, emit: (e: CoreEvent) => void, lookups: StepLookups, now: () => Date) {
    this.ledger = ledger; this.turnId = turnId; this.emit = emit; this.lookups = lookups; this.now = now;
    this.seq = (ledger.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM agent_steps WHERE turn_id=?').get(turnId) as { n: number }).n;
  }
  start(callId: string, tool: string, args: unknown): void {
    const seq = ++this.seq;
    const { verb, title, detail } = describeStep(tool, args, undefined, this.lookups);
    const step: AgentStep = { id: `step-${this.turnId}-${seq}`, turn_id: this.turnId, seq, tool: stepTool(tool), verb, title, status: 'running', detail, started_at: this.now().toISOString(), ended_at: null };
    this.ledger.db.prepare('INSERT INTO agent_steps (id,turn_id,seq,tool,verb,title,status,detail,started_at,ended_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(step.id, step.turn_id, step.seq, step.tool, step.verb, step.title, step.status, step.detail, step.started_at, step.ended_at);
    this.open.set(callId, { ...step, args });
    this.emit({ type: 'agent.step', data: step });
  }
  /** attempt 收尾时还没等到 end 的工具（停、超时、被 abort）记失败。 */
  failOpen(): void {
    if (!this.open.size) return;
    this.open.clear();
    for (const s of failRunningSteps(this.ledger, this.turnId, this.now().toISOString())) this.emit({ type: 'agent.step', data: s });
  }
  end(callId: string, tool: string, result: ToolResult, isError: boolean): void {
    const open = this.open.get(callId);
    if (!open) return;
    this.open.delete(callId);
    const failed = failedResult(result, isError);
    const { args, ...base } = open;
    const verb = (alreadyResult(result, isError) ? ALREADY[base.tool]?.verb : undefined) ?? base.verb;
    const step: AgentStep = { ...base, verb, status: failed ? 'failed' : 'done', detail: describeStep(tool, args, { text: resultText(result), failed }, this.lookups).detail, ended_at: this.now().toISOString() };
    this.ledger.db.prepare('UPDATE agent_steps SET verb=?,status=?,detail=?,ended_at=? WHERE id=?').run(step.verb, step.status, step.detail, step.ended_at, step.id);
    this.emit({ type: 'agent.step', data: step });
  }
}

export function attachFile(ledger: Ledger, turnId: string, path: string, at: string): AgentFile {
  const file: AgentFile = { id: newId('file'), turn_id: turnId, ticket_id: null, path, name: basename(path), size: statSync(path).size, created_at: at };
  ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(file.id, file.turn_id, file.ticket_id, file.path, file.name, file.size, file.created_at);
  markFile(ledger, file.id, path);
  return { ...file, ...imageSize(path) };
}

/** 被打断那一句。引语取第一句，太长截成 30 字。 */
export function interruptedText(o: { quote: string } | { schedule: string }): string {
  if ('schedule' in o) return `上一轮被打断了，没做完：${o.schedule}。要重来就说「重来」。`;
  const first = o.quote.split(/[。！？!?\n]/).map((s) => s.trim()).find(Boolean) ?? '';
  const chars = [...first];
  return `上一轮被打断了，没做完：「${chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : first}」。要重来就说「重来」。`;
}

function groupBy<T extends { turn_id: string | null }>(rows: T[]): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const r of rows) if (r.turn_id) (out[r.turn_id] ??= []).push(r);
  return out;
}
const inList = (n: number) => Array.from({ length: n }, () => '?').join(',');
export function stepsFor(ledger: Ledger, turnIds: string[]): Record<string, AgentStep[]> {
  if (!turnIds.length) return {};
  return groupBy(ledger.db.prepare(`SELECT * FROM agent_steps WHERE turn_id IN (${inList(turnIds.length)}) ORDER BY turn_id,seq`).all(...turnIds) as AgentStep[]);
}
export function filesFor(ledger: Ledger, turnIds: string[]): Record<string, AgentFile[]> {
  if (!turnIds.length) return {};
  // 任务交的文件不挂在汇报下面：汇报只带票，文件在任务详情里。
  const rows = ledger.db.prepare(`SELECT * FROM agent_files WHERE turn_id IN (${inList(turnIds.length)}) ORDER BY rowid`).all(...turnIds) as AgentFile[];
  return groupBy(rows.map((f) => ({ ...f, ...imageSize(f.path) })));
}
/** 正在跑的那一轮：不给 conv 是哪条对话的都算；给 MAIN_CONV 只看主线。 */
export function runningTurnId(ledger: Ledger, conv?: string): string | null {
  const where = conv === undefined ? '' : conv === MAIN_CONV ? ' AND conv IS NULL' : ' AND conv=?';
  return (ledger.db.prepare(`SELECT id FROM turns WHERE status='running'${where} ORDER BY rowid DESC LIMIT 1`).get(...(conv === undefined || conv === MAIN_CONV ? [] : [conv])) as { id: string } | undefined)?.id ?? null;
}
