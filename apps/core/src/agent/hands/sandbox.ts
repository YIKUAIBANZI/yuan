import { spawn } from 'node:child_process';
import type { SandboxManager as Manager } from '@anthropic-ai/sandbox-runtime';
import { FLUSH_MS, killWorking } from '../../workers/process-group.ts';

export type SandboxSpec = {
  command: string;
  cwd: string;
  read: string[];
  write: string[];
  denyRead: string[];
  signal?: AbortSignal;
};
type RunSpec = { command: string; cwd: string; signal?: AbortSignal; env: NodeJS.ProcessEnv; timeoutMs: number; onData: (chunk: Buffer) => void };

// 网络放开（ask 回调一律放行）；读写范围每次调用各自带，互不串。沙盒开关关着时一直不加载这个包。
let ready: Promise<typeof Manager> | undefined;
function init(): Promise<typeof Manager> {
  ready ??= import('@anthropic-ai/sandbox-runtime').then(async ({ SandboxManager }) => {
    await SandboxManager.initialize({ network: { allowedDomains: [], deniedDomains: [], allowLocalBinding: true }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } } as never, async () => true);
    await SandboxManager.waitForNetworkInitialization();
    return SandboxManager;
  });
  return ready;
}

export async function sandboxedArgv(spec: SandboxSpec): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }> {
  const manager = await init();
  return manager.wrapWithSandboxArgv(spec.command, '/bin/bash', {
    filesystem: { denyRead: spec.denyRead, allowRead: spec.read, allowWrite: spec.write, denyWrite: [] },
  }, spec.signal, spec.cwd);
}

export async function runSandboxed(spec: SandboxSpec & RunSpec): Promise<{ exitCode: number | null }> {
  const { argv, env } = await sandboxedArgv(spec);
  return runArgv(argv, env, spec);
}

// 沙盒开关关着：不是登录 shell，PATH 不会被 path_helper 重排。
export function runDirect(spec: RunSpec): Promise<{ exitCode: number | null }> {
  return runArgv(['/bin/bash', '-c', spec.command], {}, spec);
}

async function runArgv(argv: string[], extra: NodeJS.ProcessEnv, spec: RunSpec): Promise<{ exitCode: number | null }> {
  const [cmd = '', ...rest] = argv;
  const child = spawn(cmd, rest, { cwd: spec.cwd, env: { ...spec.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  child.stdout.on('data', spec.onData);
  child.stderr.on('data', spec.onData);
  const killGroup = () => { try { process.kill(-(child.pid ?? 0), 'SIGKILL'); } catch { /* 组已经没了 */ } };
  let timedOut = false;
  let timer = setTimeout(() => {
    timedOut = true; if (child.pid) killWorking(child.pid);
    timer = setTimeout(killGroup, FLUSH_MS);
  }, spec.timeoutMs);
  spec.signal?.addEventListener('abort', killGroup, { once: true });
  if (spec.signal?.aborted) killGroup();
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      // 这个写法 pi 认，会告诉模型是超时；不说的话它只看到退出码 137。
      child.once('close', (code, sig) => timedOut ? reject(new Error(`timeout:${spec.timeoutMs / 1000}`)) : resolve({ exitCode: code ?? (sig ? 137 : null) }));
    });
  } finally {
    clearTimeout(timer);
    spec.signal?.removeEventListener('abort', killGroup);
    killGroup();
  }
}
