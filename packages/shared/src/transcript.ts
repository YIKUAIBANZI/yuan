import type { StepTool, TaskStep, TaskStepResponse, TaskTranscriptEntry, WorkerEvent } from './ledger.ts';

type Payload = {
  title?: unknown; kind?: unknown; name?: unknown; status?: unknown; reason?: unknown; toolCallId?: unknown;
  rawInput?: unknown; rawOutput?: unknown;
  request?: { toolCall?: { title?: unknown; kind?: unknown } };
  content?: unknown;
};
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});
const parse = (event: WorkerEvent): Payload | null => {
  try {
    const parsed: unknown = JSON.parse(event.payload);
    return parsed !== null && typeof parsed === 'object' ? parsed as Payload : null;
  } catch { return null; }
};
const TOOLS: Record<string, StepTool> = { read: 'read', edit: 'edit', delete: 'edit', move: 'edit', execute: 'run', search: 'search', fetch: 'web' };
const toolOf = (kind: unknown): StepTool | null => typeof kind === 'string' ? TOOLS[kind] ?? 'other' : null;

type Step = { id: number; at: string; text: string; base: string; count: number; call: string | null; tool: StepTool; failed: boolean };
type Said = { kind: 'said'; id: number; at: string; text: string; assignment: string; final: boolean };
type Tools = { kind: 'tools'; id: number; at: string; steps: Step[] };

// 工人用 echo 说的「先做了的选择」。单引号里是原样的 JSON，双引号里的引号带反斜杠。
const CHOICE_ECHO = /^[ \t]*echo[ \t]+(['"])YUAN_CHOICE:[ \t]*(\{.*?\})[ \t]*\1[ \t]*(?:&&|;)?[ \t]*/gm;
export const choiceEchoes = (command: string): string[] => [...command.matchAll(CHOICE_ECHO)].map(m => m[1] === '"' ? (m[2] ?? '').replaceAll('\\"', '"') : m[2] ?? '');

/**
 * 任务详情的对话流：工人连着说的话拼成一条，连着的工具步骤合成一条。
 * 看板那行的步骤也从这里取：同一次调用的后续更新只换标题和成败，相邻标题相同折成"×N"，没有工具标题的不算步骤。
 * 其余事件（思考、计划、核验……）不出条目，也不打断正在拼的那段话。工人事件是数据：只取已知字段当纯文本。
 */
export function taskTranscript(events: readonly WorkerEvent[]): TaskTranscriptEntry[] {
  const entries: (Said | Tools)[] = [];
  const calls = new Map<string, Step>();
  let lastStep: Step | undefined;
  for (const event of events) {
    const payload = parse(event);
    if (payload === null) continue;
    const last = entries.at(-1);
    if (event.kind === 'message_chunk') {
      const chunk = text(record(payload.content).text);
      if (chunk === null) continue;
      if (last?.kind === 'said' && last.assignment === event.assignment_id && !last.final) last.text += chunk;
      else entries.push({ kind: 'said', id: event.id, at: event.at, text: chunk, assignment: event.assignment_id, final: false });
      continue;
    }
    // 被补话打断的那一轮 status 是 stopped，它最后一句只是半路的话。
    if (event.kind === 'stop') { if (payload.status === 'completed' && last?.kind === 'said') last.final = true; continue; }
    if (event.kind !== 'tool_call' && event.kind !== 'tool_result' && event.kind !== 'permission_denied') continue;
    const denied = event.kind === 'permission_denied';
    const call = denied ? null : text(payload.toolCallId);
    const known = call === null ? undefined : calls.get(`${event.assignment_id}:${call}`);
    if (known) {
      if (payload.status === 'failed') known.failed = true;
      known.tool = toolOf(payload.kind) ?? known.tool;
    }
    const tool = denied ? text(payload.request?.toolCall?.title) : text(payload.title);
    if (tool === null) continue;
    const title = denied ? `已拒绝：${tool}（${text(payload.reason) ?? '无原因'}）` : tool;
    // 同一次调用的更新不另起一行，所以中间隔了工人的话也改回原来那一步。
    if (lastStep && call !== null && lastStep.call === call && lastStep.count === 1) { lastStep.base = lastStep.text = title; continue; }
    // 前面只拼到空白的那段话不成一条，别让它把两串工具隔开。
    if (last?.kind === 'said' && last.text.trim() === '') entries.pop();
    const group = entries.at(-1);
    const previous = group?.kind === 'tools' ? group.steps.at(-1) : undefined;
    const failed = denied || payload.status === 'failed';
    if (previous && previous.base === title) {
      previous.count += 1; previous.text = `${title} ×${previous.count}`; previous.call = call; previous.failed ||= failed; lastStep = previous;
    } else {
      const step: Step = { id: event.id, at: event.at, text: title, base: title, count: 1, call, tool: toolOf(denied ? payload.request?.toolCall?.kind : payload.kind) ?? 'other', failed };
      if (group?.kind === 'tools') group.steps.push(step);
      else entries.push({ kind: 'tools', id: event.id, at: event.at, steps: [step] });
      lastStep = step;
    }
    if (call !== null) calls.set(`${event.assignment_id}:${call}`, lastStep);
  }
  return entries.flatMap((entry): TaskTranscriptEntry[] => {
    if (entry.kind === 'tools') {
      // 只为说选择的那条命令不算步骤，和别的命令写在一起的去掉那一句。
      const steps = entry.steps.map(({ id, at, text, tool, failed }): TaskStep => ({ id, at, text: text.replace(CHOICE_ECHO, '').trim(), tool, ...failed && { failed } })).filter(s => s.text !== '');
      return steps.length ? [{ kind: 'tools', id: entry.id, at: entry.at, steps }] : [];
    }
    // 先做了的选择那一行元当场转告过，不是说给主人的话。
    const said = entry.text.replace(/^YUAN_CHOICE:.*(?:\n|$)/gm, '').trim();
    return said === '' ? [] : [{ kind: 'said', id: entry.id, at: entry.at, text: said, ...entry.final && { final: true } }];
  });
}

const OUTPUT_MAX = 20_000;
export const commandOf = (value: unknown): string | null => Array.isArray(value) && value.every(v => typeof v === 'string') ? (value.length === 3 && /^-l?c$/.test(value[1] as string) ? value[2] as string : value.join(' ')) : text(value);

/** 一步的原始内容：这次调用先后来的几条更新合起来看，后来的盖前面的。 */
export function taskStep(events: readonly WorkerEvent[]): TaskStepResponse {
  const out: TaskStepResponse = {};
  for (const event of events) {
    const payload = parse(event);
    if (payload === null) continue;
    const input = record(payload.rawInput ?? record(payload.request?.toolCall).rawInput);
    const command = commandOf(input.command) ?? commandOf(input.cmd);
    if (command !== null) out.command = command.trim();
    const path = text(input.file_path) ?? text(input.path) ?? text(input.notebook_path);
    if (path !== null) out.path = path;
    const url = text(input.url) ?? text(input.query);
    if (url !== null) out.url = url;
    const items = Array.isArray(payload.content) ? payload.content.map(record) : [];
    const said = items.flatMap(item => text(record(item.content).text) ?? []).join('\n');
    const raw = record(payload.rawOutput);
    // Claude 把命令输出裹在一层代码围栏里，那层不是输出。
    const output = /^```\w*\n([\s\S]*?)\n?```\s*$/.exec(said)?.[1] || said || text(payload.rawOutput) || text(raw.formatted_output) || text(raw.aggregated_output) || text(raw.stdout);
    if (output) { out.output = output.slice(0, OUTPUT_MAX); if (output.length > OUTPUT_MAX) out.cut = true; }
    const diffs = items.filter(item => item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string')
      .map(item => ({ path: item.path as string, before: text(item.oldText) ?? '', after: item.newText as string }));
    if (diffs.length > 0) out.diffs = diffs;
  }
  return out;
}
