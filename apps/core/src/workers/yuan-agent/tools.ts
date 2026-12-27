// 子 agent 的六件工具：pi 的实现，改成 Claude Code 的名字和参数形状，core 的权限策略原样认。
// 路径在这里先换成绝对路径再执行：问 core 的那条和真动手的那条是同一个路径。
import { spawn } from 'node:child_process';
import { access, glob } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createBashTool, createEditTool, createFindTool, createGrepTool, createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { srtCli } from '../codex.ts';
import { FLUSH_MS, killWorking } from '../process-group.ts';

const DEFAULT_TIMEOUT_S = 60;
const UNICODE_SPACES = /[\xA0\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gu;

// 和 pi 的 resolveToCwd 同一套规则（@ 前缀、~、file://），否则问的路径和写的路径会对不上。
export function absolutePath(p: string, cwd: string): string {
  let s = p.replace(UNICODE_SPACES, ' ');
  if (s.startsWith('@')) s = s.slice(1);
  if (s === '~') s = homedir(); else if (s.startsWith('~/')) s = join(homedir(), s.slice(2));
  if (s.startsWith('file://')) s = new URL(s).pathname;
  return isAbsolute(s) ? resolve(s) : resolve(cwd, s);
}

type Args = Record<string, unknown>;
// 发给 core 的 rawInput：Claude Code 的字段名。
export function claudeInput(name: string, args: Args, cwd: string): Args {
  const at = (p: unknown) => absolutePath(typeof p === 'string' ? p : '.', cwd);
  if (name === 'Read') return { file_path: at(args.path), ...(args.offset !== undefined && { offset: args.offset }), ...(args.limit !== undefined && { limit: args.limit }) };
  if (name === 'Write') return { file_path: at(args.path), content: args.content };
  if (name === 'Edit') return { file_path: at(args.path), edits: args.edits };
  if (name === 'Bash') return { command: args.command, ...(args.timeout !== undefined && { timeout: args.timeout }) };
  if (name === 'Glob' || name === 'Grep') return { pattern: args.pattern, path: at(args.path), ...(args.glob !== undefined && { glob: args.glob }) };
  // 搜索、读网页和外部工具：参数原样给 core，策略认 { query }、{ url }。
  return args;
}
export const KIND: Record<string, string> = { Read: 'read', Write: 'edit', Edit: 'edit', Bash: 'execute', Glob: 'search', Grep: 'search', WebSearch: 'fetch', WebFetch: 'fetch' };

const EXTERNAL = 'mcp__yuan__';
// 看板上的标题：人话，外部工具写成 服务.工具（口子上的名字是 服务__工具）。
export function toolTitle(name: string, input: Args): string {
  if (name === 'WebSearch') return `搜索 ${String(input.query)}`;
  if (name === 'WebFetch') return `读网页 ${String(input.url)}`;
  if (name.startsWith(EXTERNAL)) return name.slice(EXTERNAL.length).replace('__', '.');
  const what = input.command ?? input.file_path ?? input.pattern;
  return typeof what === 'string' ? `${name} ${what}` : name;
}

export type Port = { socket: string; token: string };
type PortTool = { name: string; description?: string; inputSchema: object };
type CallResult = { content: { type: string; text?: string }[]; isError?: boolean };

function portRpc<T>(port: Port, method: string, params: unknown, signal?: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: port.socket, path: '/worker', method: 'POST', headers: { authorization: `Bearer ${port.token}`, 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) { fail(new Error(`工具口 HTTP ${res.statusCode}`)); return; }
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { result?: T; error?: { message: string } };
        if (msg.error) fail(new Error(msg.error.message)); else done(msg.result as T);
      });
    });
    signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    req.once('error', fail);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  });
}

// 本票工具口上的工具：搜索、读网页在 core 执行，外部工具的白名单和审批也在 core；这里只转参数、转回文字。
export async function portTools(port: Port): Promise<AgentTool[]> {
  const { tools } = await portRpc<{ tools: PortTool[] }>(port, 'tools/list', {});
  return tools.map((t) => {
    const name = t.name === 'WebSearch' || t.name === 'WebFetch' ? t.name : `${EXTERNAL}${t.name}`;
    return {
      name, label: name, description: t.description ?? '', parameters: t.inputSchema as never,
      execute: async (_id: string, args: unknown, signal?: AbortSignal) => {
        const r = await portRpc<CallResult>(port, 'tools/call', { name: t.name, arguments: args }, signal);
        const text = r.content.map((c) => c.text ?? '').join('');
        if (r.isError) throw new Error(text);
        return { content: [{ type: 'text' as const, text }], details: undefined };
      },
    } as AgentTool;
  });
}

export type Shell = { settings: string; env: NodeJS.ProcessEnv; groups: Set<number> };

// 每条命令一个独立进程组跑在 srt 里；取消、超时、子 agent 退出都按组杀。settings 为空是 open 档，直接交 /bin/sh（不是登录 shell，PATH 里的命令垫片不会被挪后）。
function srtExec(shell: Shell) {
  return (command: string, cwd: string, { onData, signal, timeout }: { onData: (d: Buffer) => void; signal?: AbortSignal; timeout?: number }) => new Promise<{ exitCode: number | null }>((done, fail) => {
    if (signal?.aborted) { fail(new Error('aborted')); return; }
    const [program, args] = shell.settings ? [process.execPath, [srtCli(), '--settings', shell.settings, '-c', command]] : ['/bin/sh', ['-c', command]];
    const child = spawn(program, args, { cwd, env: shell.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const pid = child.pid; if (pid) shell.groups.add(pid);
    let why: 'aborted' | 'timeout' | undefined;
    const kill = (reason: 'aborted' | 'timeout') => { why ??= reason; if (pid) killGroup(pid); };
    const secs = timeout ?? DEFAULT_TIMEOUT_S;
    let timer = setTimeout(() => {
      why ??= 'timeout'; if (pid) killWorking(pid);
      timer = setTimeout(() => kill('timeout'), FLUSH_MS);
    }, secs * 1000);
    const onAbort = () => kill('aborted'); signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.once('error', fail);
    child.once('close', (code, sig) => {
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (pid) { killGroup(pid); shell.groups.delete(pid); }
      if (why === 'aborted') fail(new Error('aborted'));
      else if (why === 'timeout') fail(new Error(`timeout:${secs}`));
      else done({ exitCode: code ?? (sig ? 137 : null) });
    });
  });
}
export function killGroup(pid: number): void {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* 组已经没了 */ }
}

const SKIP = ['node_modules', '.git'];

// pi 的 Glob 默认要 fd；用 Node 自带的 glob，不下载任何东西。
const findOps = {
  exists: (p: string) => access(p).then(() => true, () => false),
  glob: async (pattern: string, cwd: string, { limit }: { limit: number }) => {
    const out: string[] = [];
    for await (const f of glob(pattern, { cwd, exclude: (f: string) => SKIP.some(s => f.split('/').includes(s)) })) {
      out.push(f); if (out.length >= limit) break;
    }
    return out;
  },
};

// pi 的说明写着没有默认超时，这里有；macOS 也没有 timeout 命令，不说它会先白试一次。
const BASH_TIMEOUT = `最多跑几秒，不写按 ${DEFAULT_TIMEOUT_S}。到点命令被杀，已有的输出照样交回。跑测试这类可能挂住的，写个短的，比如 30。${process.platform === 'darwin' ? '这台机器没有 timeout 命令，用这个参数。' : ''}`;
function bashTool(cwd: string, shell: Shell): AgentTool {
  const tool = createBashTool(cwd, { exposeSessionEnvironment: false, operations: { exec: srtExec(shell) } }) as unknown as AgentTool;
  const { properties, ...rest } = tool.parameters as unknown as { properties: Record<string, object> };
  return { ...tool, parameters: { ...rest, properties: { ...properties, timeout: { ...properties.timeout, description: BASH_TIMEOUT } } } as never };
}

export function workerTools(cwd: string, shell: Shell): AgentTool[] {
  const named = (name: string, tool: AgentTool): AgentTool => ({
    ...tool, name, label: name,
    // pi 先 prepareArguments 再 beforeToolCall：路径在这里换成绝对的，问 core 和执行用的就是同一个。
    prepareArguments: (raw: unknown) => {
      const a = (tool.prepareArguments ? tool.prepareArguments(raw) : raw) as Args;
      return a && typeof a === 'object' && typeof a.path === 'string' ? { ...a, path: absolutePath(a.path, cwd) } : a;
    },
  } as AgentTool);
  return [
    named('Read', createReadTool(cwd) as unknown as AgentTool),
    named('Write', createWriteTool(cwd) as unknown as AgentTool),
    named('Edit', createEditTool(cwd) as unknown as AgentTool),
    named('Bash', bashTool(cwd, shell)),
    named('Glob', createFindTool(cwd, { operations: findOps }) as unknown as AgentTool),
    named('Grep', createGrepTool(cwd) as unknown as AgentTool),
  ];
}
