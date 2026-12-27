import type { StepTool, TaskStep, TaskTranscriptEntry, WorkerReport } from '@yuan/shared';
import { firstSentence, parseReport } from '@yuan/shared';

/** 过程里的一站：工人说要做的事是标题，跟着的工具调用是它的步骤。 */
export type TrailNode = { id: number; at: string; title: string; rest: string; steps: TaskStep[]; tool: StepTool | 'said'; failed: boolean };
/** past：已经交代过、后来又接着做了的那一轮，过程收成一行。 */
export type FlowBlock<T> =
  | { kind: 'trail'; id: number; nodes: TrailNode[]; past: boolean }
  | { kind: 'report'; id: number; at: string; report: WorkerReport }
  | { kind: 'line'; line: T };

// 一站里几种都干了，挑最说明问题的那种当图标：改了东西比读了东西要紧。
const WEIGHT: StepTool[] = ['edit', 'web', 'run', 'search', 'read', 'other'];
const COUNTS: Record<StepTool, (n: number) => string> = {
  edit: n => `改了 ${n} 处`, web: n => `查了 ${n} 次网页`, run: n => `跑了 ${n} 条命令`, search: n => `搜了 ${n} 次`, read: n => `读了 ${n} 个文件`, other: n => `做了 ${n} 步`,
};
const plain = (text: string) => text.replace(/\*\*|`/g, '').replace(/^#{1,6}\s+/, '').replace(/[：:]$/, '');

function node(id: number, at: string, said: string, steps: TaskStep[]): TrailNode {
  const { head, rest } = firstSentence(said);
  const tools = WEIGHT.filter(t => steps.some(s => s.tool === t));
  const title = head ? plain(head) : steps.length === 1 ? (steps[0] as TaskStep).text : tools.map(t => COUNTS[t](steps.filter(s => s.tool === t).length)).join('，');
  return { id, at, title, rest, steps, tool: tools[0] ?? 'said', failed: steps.length > 0 && steps.every(s => s.failed) };
}

/** 对话流排成一段段：连着的过程收成一条线，收工时说的那段拿出来当交代，别的行（补话、换人、代答）照原位。 */
export function flowBlocks<T extends object>(flow: readonly (T | { at: string; entry: TaskTranscriptEntry })[]): FlowBlock<T>[] {
  const out: FlowBlock<T>[] = [];
  const add = (n: TrailNode) => {
    const last = out.at(-1);
    if (last?.kind === 'trail') last.nodes.push(n); else out.push({ kind: 'trail', id: n.id, nodes: [n], past: false });
  };
  for (const item of flow) {
    if (!('entry' in item)) { out.push({ kind: 'line', line: item }); continue; }
    const { entry } = item;
    if (entry.kind === 'said' && entry.final) {
      const report = parseReport(entry.text);
      if (report.lead || report.body) out.push({ kind: 'report', id: entry.id, at: entry.at, report });
    } else if (entry.kind === 'said') add(node(entry.id, entry.at, entry.text, []));
    else {
      const last = out.at(-1); const open = last?.kind === 'trail' ? last.nodes.at(-1) : undefined;
      // 刚说了要做什么、还没动手的那一站，接下来的步骤就是它的。
      if (last?.kind === 'trail' && open?.tool === 'said') { const { title, rest } = open; last.nodes[last.nodes.length - 1] = { ...node(open.id, open.at, '', entry.steps), title, rest }; }
      else add(node(entry.id, entry.at, '', entry.steps));
    }
  }
  const lastTrail = out.findLastIndex(b => b.kind === 'trail');
  return out.map((b, n) => b.kind === 'trail' && out.slice(n, lastTrail).some(x => x.kind === 'report') ? { ...b, past: true } : b);
}
