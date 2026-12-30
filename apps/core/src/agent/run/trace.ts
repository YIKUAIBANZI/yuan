// 换新会话时跟在元那句回复后面的一行「做过什么」：工具结果只活在 CLI 会话里，不带这行它不知道自己查过什么。
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStep } from '@yuan/shared';
import type { Ledger } from '../../ledger/db.ts';
import { resultsDir } from '../clip.ts';
import { dataBlock, oneLine } from '../data.ts';
import { stepsFor } from '../turns.ts';

const TITLE_CHARS = 60;
const LINE_CHARS = 300;
// 流水回执、任务行或背景块里已经有的，不再说一遍。
const RECORDED = new Set(['dispatch_task', 'steer_task', 'takeover_task', 'cancel_task', 'accept_task', 'land_task', 'list_tasks', 'list_worker_tools', 'get_task',
  'assign_bot', 'steer_bot', 'answer_bot', 'plan', 'judge_step', 'cancel_plan', 'remember', 'propose_forget', 'consolidate_now', 'jot', 'wait_owner', 'list_waits', 'settle_wait']);

function stepText(s: AgentStep): string {
  const chars = [...oneLine(s.title)];
  const title = chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS - 1).join('')}…` : chars.join('');
  return `${s.verb} ${title}`.trim() + (s.status === 'failed' ? '（没成）' : '');
}

function stepsLine(steps: AgentStep[]): string {
  const runs: { text: string; n: number }[] = [];
  for (const s of steps) {
    const text = stepText(s); const prev = runs.at(-1);
    if (prev?.text === text) prev.n++; else runs.push({ text, n: 1 });
  }
  const items = runs.map((r) => r.n > 1 ? `${r.text} ×${r.n}` : r.text);
  const render = (n: number) => `这一轮做过：${items.slice(0, n).join('；')}${n < items.length ? `；还有 ${items.length - n} 样` : ''}`;
  let n = items.length;
  while (n > 1 && render(n).length > LINE_CHARS) n--;
  return render(n);
}

/** 每一轮的那一行，没什么可说的轮不在里面。
 * 包成数据块：标题里有网址、搜索词这类外面来的字；不包的一行跟在回复后面，模型还会当成页脚照着写（现场那行出过）。 */
export function didLines(ledger: Ledger, dataDir: string, turnIds: string[]): Map<string, string> {
  const steps = stepsFor(ledger, turnIds);
  const dir = resultsDir(dataDir);
  const saved = existsSync(dir) ? readdirSync(dir) : [];
  return new Map(turnIds.flatMap((id): [string, string][] => {
    const own = (steps[id] ?? []).filter((s) => !RECORDED.has(s.tool));
    if (!own.length) return [];
    const results = saved.some((f) => f.startsWith(`${id}-`)) ? `；大结果在 ${join(dir, id)}-*` : '';
    return [[id, dataBlock('turn_steps', `（${stepsLine(own)}${results}）`)]];
  }));
}
