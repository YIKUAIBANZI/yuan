import { delimiter, dirname } from 'node:path';
import { agentDirs, scanAgents } from '../../agent/brain/catalog.ts';
import { baseWorkerEnv } from '../env.ts';
import type { FloorShims } from '../floor-shims.ts';
import type { WorkersRegistry } from '../registry.ts';
import type { RunnerState } from './state.ts';
/** open 档工人进程的环境：命令垫片放哪、第三方 agent 的解释器目录。直连对话的 agent 用同一份。 */
export function openWorkerEnv(worker: Pick<WorkersRegistry['workers'][string], 'adapter' | 'agent'>, shims: FloorShims, env: NodeJS.ProcessEnv): Record<string, string> {
  if (worker.adapter === 'claude-agent-acp') return { CLAUDE_ENV_FILE: shims.envFile };
  const path = worker.adapter === 'acp' ? scanAgents(agentDirs(env)).get(worker.agent as string) : undefined;
  return { PATH: [shims.dir, ...(path ? [dirname(path)] : []), baseWorkerEnv(env).PATH ?? ''].join(delimiter) };
}
// open 档的 PATH 最前是命令垫片。Claude Code 自己要从 PATH 调 security 读钥匙串，它的进程不放垫片，只经 CLAUDE_ENV_FILE 放进每条 Bash。
export function shimPath(run: RunnerState): string { return `${run.shims.dir}:${baseWorkerEnv(run.options.env).PATH ?? ''}`; }
// 第三方 agent 多是脚本，同目录的解释器要在 PATH 上，排在垫片后面。
export function openEnv(run: RunnerState, worker: WorkersRegistry['workers'][string]): Record<string, string> { return openWorkerEnv(worker, run.shims, run.options.env); }
