// 起一个官方 CLI 子进程，按行读 JSON，按三段停（ADR-053）。只碰它的 stdin/stdout，不碰它的家目录。
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { CLI_ENV_KEYS, mergeNoProxy } from '../../workers/env.ts';
import { processGroupExists, terminateProcessGroup, terminateProcessGroupSync } from '../../workers/process-group.ts';

/** CLI 子进程能看到的环境：不带任何模型 key 和渠道凭据；同时把本机回环放进 NO_PROXY/no_proxy，避免本地 MCP 和回环连接被系统 SOCKS 代理劫持。 */
export function cliEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of CLI_ENV_KEYS) if (env[k] !== undefined) out[k] = env[k];
  const noProxy = mergeNoProxy(out.NO_PROXY, out.no_proxy);
  out.NO_PROXY = noProxy;
  out.no_proxy = noProxy;
  return { ...out, ...extra };
}

export type Proc = {
  readonly pid: number;
  send(message: unknown): void;
  /** 退出（或起不来）时 resolve；spawnError 是 ENOENT 之类。 */
  exited: Promise<{ code: number | null; spawnError?: string }>;
  stderrTail(): string;
  stop(): Promise<void>;
  kill(): void;
};

/** 先关 stdin 让它自己退；3 秒不退 SIGTERM 整个进程组，再 3 秒 SIGKILL。 */
export const STOP_GRACE_MS = 3000;

export function startProc(o: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; onMessage: (m: Record<string, unknown>) => void }): Proc {
  const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let tail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { tail = (tail + chunk).slice(-2000); });
  // 写进已退出的进程会 EPIPE；结果由 exited 报，这里不再抛。
  child.stdin.on('error', () => {});
  // 只按 \n 切行：readline 会把 U+2028、U+2029 也当换行，模型的话里带一个，这条 JSON 就断成两截。
  let rest = '';
  const take = (lines: string[]) => {
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; } // CLI 偶尔往 stdout 打以 { 开头的普通日志。
      if (message && typeof message === 'object') o.onMessage(message as Record<string, unknown>);
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { const lines = (rest + chunk).split('\n'); rest = lines.pop() ?? ''; take(lines); });
  // 退出前最后一行可能没带换行。
  child.stdout.on('end', () => { take([rest]); rest = ''; });
  const exited = new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
    child.once('error', (e) => resolve({ code: null, spawnError: (e as NodeJS.ErrnoException).code ?? e.message }));
    child.once('exit', (code) => resolve({ code }));
  });
  const pid = child.pid ?? -1;
  let gone = false;
  void exited.then(() => { gone = true; });
  return {
    pid,
    send: (message) => { if (!gone && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`); },
    exited,
    stderrTail: () => tail,
    async stop() {
      child.stdin.end();
      await Promise.race([exited, delay(STOP_GRACE_MS)]);
      if (pid > 1) await terminateProcessGroup(pid, STOP_GRACE_MS);
    },
    kill() { if (pid > 1) terminateProcessGroupSync(pid); },
  };
}

/** 上次 core 崩掉留下的 CLI 进程组：还活着、命令确实是这家 CLI，才杀。 */
export function reapStale(pid: number, command: string): void {
  if (pid <= 1 || !processGroupExists(pid)) return;
  let line: string;
  try { line = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); } catch { return; } // 进程刚好没了。
  if (line.includes(command)) terminateProcessGroupSync(pid);
}

/** 跑一次官方命令拿输出（`claude auth status --json`、`codex login status`，后台的一次问答）。input 从标准输入进；signal 中止就杀掉。 */
// stderr 也收：有的 CLI 把状态写在 stderr（codex login status）。
export function runOnce(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000,
  o: { input?: string; signal?: AbortSignal; cwd?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string; spawnError?: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'],
      ...(o.cwd && { cwd: o.cwd }), ...(o.signal && { signal: o.signal, killSignal: 'SIGKILL' }) });
    // 没给 input 就是空的标准输入；没读完就退了会 EPIPE，结果由 exit 报。
    child.stdin.on('error', () => {}); child.stdin.end(o.input);
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr, spawnError: (e as NodeJS.ErrnoException).code ?? e.message }); });
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** 模型页那一行的版本：跑一次 `--version`，取第一个像版本号的；没装、跑不出来就没有。 */
export async function cliVersion(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const r = await runOnce(command, [...args, '--version'], env);
  return /\d+\.\d+[\w.+-]*/.exec(r.stdout)?.[0];
}
