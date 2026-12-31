import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type ClientCapabilities } from '@agentclientprotocol/sdk';
import { QUOTA_OUT, type WorkerAdapter, type WorkerHandle, type WorkerResult, type WorkerStart } from '@yuan/shared';
import type { KeyedApiModel } from '../agent/brain/api-models.ts';
import { agentDirs, agentOf, scanAgents } from '../agent/brain/catalog.ts';
import { noteFailure } from '../agent/brain/failure.ts';
import { baseWorkerEnv, buildWorkerEnv } from './env.ts';
import { openLlmPort, type LlmPort } from './llm-port.ts';
import { srtSettings } from './sandbox.ts';
import { withoutNotes } from './deliverables.ts';
import { FinalWorkerMessage } from './question.ts';
import { modelMatches } from './models.ts';
import { claudeQuota, parseApiQuota, parseCodexQuota, parseThirdQuota, parseWorkerQuota, WorkerQuotaError, type ClaudeRateLimit } from './quota.ts';
import { buildCodexEnv, CODEX_ACP_NAME, CODEX_ACP_VERSION, CODEX_MODE, CODEX_OPEN_MODE, codexCommand, codexGitWritePaths, codexInstall, codexSrtSettings, ensureCodexHome, normalizeCodexPermission, ownCodexHome, rejectOption, writeCodexSettings, type CodexMcpCall } from './codex.ts';
import type { buildSandboxConfig } from './sandbox.ts';
import { agentSessionDir } from './agent-sessions.ts';
import { terminateProcessGroup } from './process-group.ts';
import { codexRetry, upstreamRetry, watchAntigravity, type UpstreamRetry } from './upstream.ts';
import { readableDirs } from './task-dir.ts';
export const WORKER_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite'];
// 原生档：主人的 Claude Code 全局设置 + 技能和子 agent。
export const NATIVE_TOOLS = [...WORKER_TOOLS, 'Task', 'Skill'];
export class WorkerSafetyError extends Error {}
/** 工人明确回绝接上原来的会话（历史没了、没登录）：再试一次还是一样，不重试。 */
export class WorkerResumeError extends Error {}
/** 连不上模型、重试完了：会话还在，隔一会儿能接着做。 */
export class WorkerUpstreamError extends Error {}
// 适配器把真原因放在 data 里，message 常常只有一句 Internal error。
function rpcErrorText(error: RequestError): string {
  const { message, details } = (error.data ?? {}) as { message?: unknown; details?: unknown };
  const more = [message, details].find((v) => typeof v === 'string' && v.trim() && !error.message.includes(v.trim())) as string | undefined;
  return (more ? `${error.message}：${more.trim()}` : error.message).slice(0, 500);
}
export type AgentCommand = { command: string; args: string[] };
export function adapterCommand(): AgentCommand {
  const require = createRequire(import.meta.url);
  // 解析已安装、锁定版本的入口；绝不使用 npx。
  return { command: process.execPath, args: [require.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js')] };
}
// sandbox 不给是 open 档：不带沙盒，但保留 default 权限回调（由 yuan 统一 PDP 静默放行常规操作并拦截 rm/地板动作）。
export function sessionOptions(model: string | null | undefined, sandbox: unknown, native = false, effort?: string | null) {
  return { ...(sandbox !== undefined && { sandbox }), settingSources: native ? ['user'] : [], tools: native ? [...NATIVE_TOOLS] : [...WORKER_TOOLS], strictMcpConfig: true, mcpServers: [], allowDangerouslySkipPermissions: false, persistSession: true, ...(model && { model }), ...(effort && { effort }) };
}
/** 直连对话：设置、工具、MCP 都用 Claude Code 自己的默认，和主人在终端里开的一样；只留权限回调。 */
export function directOptions(model: string | null | undefined, effort?: string | null) {
  return { allowDangerouslySkipPermissions: false, persistSession: true, ...(model && { model }), ...(effort && { effort }) };
}
// 工人的外部工具只经 core 的桥：一台叫 yuan 的 stdio MCP，连本票的 socket。
export const WORKER_MCP_BRIDGE = fileURLToPath(new URL('../agent/brain/mcp-bridge.mjs', import.meta.url));
export const YUAN_AGENT = fileURLToPath(new URL('./yuan-agent/agent.ts', import.meta.url));
// 子 agent 的命令跑在 srt 里：和 Codex 一样放行本票的 git 写路径，仓库的 .git 和 Claude/MCP 配置不许改。
function yuanAgentSrtSettings(config: ReturnType<typeof buildSandboxConfig>, cwd: string, gitWrite: string[]) {
  const base = srtSettings(config);
  return { ...base, filesystem: { ...base.filesystem, allowWrite: [...base.filesystem.allowWrite, ...gitWrite],
    denyWrite: [...base.filesystem.denyWrite, join(cwd, '.git'), join(cwd, '.claude'), join(cwd, '.mcp.json')] } };
}
export function workerMcpServers(tools: WorkerStart['tools']) {
  return tools ? [{ name: 'yuan', command: process.execPath, args: [WORKER_MCP_BRIDGE], env: [{ name: 'YUAN_MCP_SOCKET', value: tools.socket }, { name: 'YUAN_MCP_TOKEN', value: tools.token }] }] : [];
}
/** 直连对话的工具和 MCP 是主人自己配的，不核；权限模式要核，变了就没有权限回调。 */
export function validDirectInit(value: unknown, model?: string | null): boolean {
  const m = value as { permissionMode?: unknown; model?: unknown };
  return m.permissionMode === 'default' && modelMatches(m.model, model);
}
// mcp：这张票开了工具口。开了只认 yuan 这一台、工具只多 mcp__yuan__ 开头的；没开一台都不许有。桥连不上时 yuan 的工具可能不在，不强求。
// native：原生档。2.1.330 真机实录：开了 Task 后主会话不再带 WebFetch，所以少它也认。
export function validInit(value: unknown, model?: string | null, mcp = false, native = false, mode = 'default'): boolean {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  if (!Array.isArray(m.tools) || !Array.isArray(m.mcp_servers)) return false;
  const tools = m.tools as unknown[];
  const builtin = tools.filter((t) => !(typeof t === 'string' && t.startsWith('mcp__')));
  const external = tools.filter((t) => typeof t === 'string' && t.startsWith('mcp__')) as string[];
  const servers = (m.mcp_servers as unknown[]).map((s) => (s && typeof s === 'object' ? (s as { name?: unknown }).name : undefined));
  const same = (want: string[]) => builtin.length === want.length && want.every((t) => builtin.includes(t));
  const toolsOk = native ? same(NATIVE_TOOLS) || same(NATIVE_TOOLS.filter((t) => t !== 'WebFetch')) : same(WORKER_TOOLS);
  return m.permissionMode === mode && toolsOk
    && (mcp ? servers.length === 1 && servers[0] === 'yuan' && external.every((t) => t.startsWith('mcp__yuan__')) : servers.length === 0 && external.length === 0)
    && modelMatches(m.model, model);
}
// Codex 用结构化错误报额度用完（codexErrorInfo=usageLimitExceeded），文字在 data.message 里。
export function codexQuotaFromError(error: unknown) {
  const data = error && typeof error === 'object' ? (error as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object' || (data as { codexErrorInfo?: unknown }).codexErrorInfo !== 'usageLimitExceeded') return null;
  const message = (data as { message?: unknown }).message;
  const parsed = typeof message === 'string' ? parseCodexQuota(message) : null;
  if (parsed) return parsed;
  const raw = typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : 'usageLimitExceeded';
  return { raw, reset_text: null, message: `工人${QUOTA_OUT}；重置时间未知（${raw}）` };
}
type ConfigSelect = { value: string; name: string; description?: string | null };
type ConfigOption = { id: string; category?: string | null; type: string; currentValue?: unknown; options?: unknown };
/** 下拉项摊平：分组的拆开。大脑和工人都按 ACP 的 category（model、thought_level）找选项。 */
export const configValues = (o?: ConfigOption): ConfigSelect[] => o?.type === 'select'
  ? (o.options as (ConfigSelect | { group: string; options: ConfigSelect[] })[]).flatMap((v) => 'group' in v ? v.options : [v]) : [];
export const configOptionOf = <T extends { category?: string | null }>(options: T[] | null | undefined, category: string): T | undefined => options?.find((o) => o.category === category);
const configValue = (response: unknown, id: string): unknown => {
  const options = response && typeof response === 'object' ? (response as { configOptions?: unknown }).configOptions : undefined;
  return Array.isArray(options) ? (options.find(o => o && typeof o === 'object' && (o as { id?: unknown }).id === id) as { currentValue?: unknown } | undefined)?.currentValue : undefined;
};
export class AcpAdapter implements WorkerAdapter {
  readonly id = 'claude-code';
  // dataDir：Codex 和子 agent 的 srt 配置写在 <dataDir>/sandbox/ 下；command 只给替身用，传了就不包 srt。
  // apiModel：子 agent 用的模型和 key，key 只留在 core 的本票模型口里。
  // ownFolder：主人的直连对话。用他自己的文件夹和各家的原生配置，不按工人 worktree 的规矩拒，也不换成工人的工具组。
  private readonly options: { env: NodeJS.ProcessEnv; command?: AgentCommand; startupTimeoutMs?: number; dataDir?: string; apiModel?: (id: string | null) => Promise<KeyedApiModel | null>; ownFolder?: boolean };
  constructor(options: AcpAdapter['options']) { this.options = options; }
  // 只有演示和单测不给 dataDir。
  private note(type: string, error: unknown): void { if (this.options.dataDir) noteFailure(this.options.dataDir, type, error); }
  async start(input: WorkerStart): Promise<WorkerHandle> {
    const direct = this.options.ownFolder === true;
    if (!direct) {
      try { lstatSync(join(input.cwd, '.claude/settings.local.json')); throw new WorkerSafetyError('worktree 存在 .claude/settings.local.json，拒绝开工'); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    }
    const kind = input.adapter ?? 'claude-agent-acp';
    if (kind !== 'claude-agent-acp' && kind !== 'codex-acp' && kind !== 'yuan-agent' && kind !== 'acp') throw new WorkerSafetyError('未知的工人类型，拒绝开工');
    const codex = kind === 'codex-acp'; const own = kind === 'yuan-agent'; const third = kind === 'acp'; const open = input.sandbox === undefined;
    let command: AgentCommand; let env: NodeJS.ProcessEnv;
    let picked: KeyedApiModel | null = null; let settingsFile = '';
    if (third) {
      // 第三方 agent 没有元能核验的沙盒配置，只在放开档用。
      if (!open) throw new WorkerSafetyError('这家工人只能在放开档用');
      const a = input.agent ? agentOf(input.agent) : undefined;
      if (!a?.args) throw new WorkerSafetyError('未知的工人类型，拒绝开工');
      const path = scanAgents(agentDirs(this.options.env)).get(a.id) ?? input.executable;
      command = this.options.command ?? { command: path, args: a.args };
      // 和大脑一样把它所在的目录放进 PATH，同目录的解释器才找得到；runner 给的 PATH 带着命令垫片，排在最前。
      const base = baseWorkerEnv(this.options.env);
      env = { ...base, PATH: [dirname(path), base.PATH].filter(Boolean).join(delimiter), ...a.env, ...input.env };
    } else if (own) {
      if (!input.env.TMPDIR) throw new WorkerSafetyError('子 agent 缺本票临时目录');
      picked = await this.options.apiModel?.(input.model ?? null) ?? null;
      if (!picked) throw new WorkerSafetyError('没有可用的模型');
      // 派工点名的档位换掉这个模型默认的 thinking。
      if (input.effort) picked = { ...picked, spec: { ...picked.spec, thinking: input.effort as NonNullable<KeyedApiModel['spec']['thinking']> } };
      if (!this.options.dataDir) throw new WorkerSafetyError('子 agent 缺数据目录，无法写沙盒配置');
      const repo = existsSync(join(input.cwd, '.git'));
      const name = basename(repo ? input.cwd : input.env.TMPDIR).replace(/[^-a-zA-Z0-9_]/g, '_') || randomUUID();
      if (!open) settingsFile = await writeCodexSettings(this.options.dataDir, name, yuanAgentSrtSettings(input.sandbox as ReturnType<typeof buildSandboxConfig>, input.cwd, repo ? codexGitWritePaths(input.cwd) : []), 'yuan-agent');
      command = this.options.command ?? { command: process.execPath, args: ['--no-warnings', YUAN_AGENT] };
      // 不带 Claude Code 的那几项设置；PI_OFFLINE 让 pi 不去下载 rg/fd。
      env = { ...baseWorkerEnv(this.options.env), ...input.env, PI_OFFLINE: '1' };
    } else if (codex) {
      if (!direct) {
        try { lstatSync(join(input.cwd, '.codex')); throw new WorkerSafetyError('worktree 存在 .codex，拒绝开工'); }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      }
      const home = this.options.env.HOME;
      if (!home) throw new WorkerSafetyError('没有 HOME，无法准备 Codex 工人目录');
      const install = codexInstall(); const codexHome = direct ? ownCodexHome(home) : ensureCodexHome(home);
      env = buildCodexEnv(this.options.env, install, codexHome, input.env, open, input.model, input.effort, direct);
      if (this.options.command) command = this.options.command;
      else if (open) command = codexCommand(null, install);
      else {
        if (!this.options.dataDir) throw new WorkerSafetyError('Codex 工人缺数据目录，无法写沙盒配置');
        // 没仓库的任务目录不是 git 工作区，没有要放开的 git 写路径；目录按标题起名，中文会全被替换成下划线而撞名，改用本票 TMPDIR 名。
        const repo = existsSync(join(input.cwd, '.git'));
        const settings = codexSrtSettings(input.sandbox as ReturnType<typeof buildSandboxConfig>, input.cwd, codexHome, install, repo ? codexGitWritePaths(input.cwd) : [], input.tools && { socket: input.tools.socket, bridge: WORKER_MCP_BRIDGE });
        const name = basename(repo ? input.cwd : input.env.TMPDIR ?? '').replace(/[^-a-zA-Z0-9_]/g, '_') || randomUUID();
        command = codexCommand(await writeCodexSettings(this.options.dataDir, name, settings), install);
      }
    } else {
      command = this.options.command ?? adapterCommand();
      env = { ...buildWorkerEnv(this.options.env, input.executable, input.model, direct), ...input.env };
    }
    const child = spawn(command.command, command.args, { cwd: input.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    const stderrEnd = new Promise<void>((resolve) => { child.stderr.once('close', resolve); });
    let exited = false;
    const exit = new Promise<void>((resolve) => { child.once('exit', () => { exited = true; resolve(); }); child.once('error', () => { exited = true; resolve(); }); });
    let killing: Promise<void> | undefined;
    const kill = (): Promise<void> => killing ??= (async () => { if (child.pid) await terminateProcessGroup(child.pid); await exit; })();
    if (!child.pid) { await kill(); throw new Error('无法启动工人'); }
    const pid = child.pid; const processCommand = [command.command, ...command.args].join(' ');
    // 断线类的报错自己说不出原因，补上进程最后的 stderr；工人明说的 RPC 错误补上 data 里那句。
    const explain = async (error: unknown): Promise<void> => {
      if (!(error instanceof Error) || error instanceof WorkerSafetyError) return;
      if (error instanceof RequestError) { error.message = rpcErrorText(error); return; }
      await kill();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([stderrEnd, new Promise<void>((resolve) => { timer = setTimeout(resolve, 200); })]); clearTimeout(timer);
      if (stderr.trim()) error.message += `；工人 stderr：${stderr.trim().slice(-300)}`;
    };
    let sessionId: string | undefined; let initialized = false; let invalid: WorkerSafetyError | undefined; const lastMessage = new FinalWorkerMessage();
    const usageIds = new Set<string>();
    const permissionCancels = new Set<() => void>();
    const mcpCalls = new Map<string, CodexMcpCall>();
    // 在重试上游、还没接上。接上的凭据是又想了或又动了手：话不算，Claude 放弃时那句 API Error 也是一条话。
    let retrying = false;
    const upstream = (retry: UpstreamRetry) => { retrying = true; input.onEvent('upstream_retry', retry); };
    let cancel = async () => {};
    let llm: LlmPort | undefined;
    const app = client({ name: 'yuan' })
      .onNotification(methods.client.session.update, ({ params }) => {
        const u = params.update;
        const retry = codex ? codexRetry(u) : null;
        if (retry) { upstream(retry); return; }
        if (['agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate)) retrying = false;
        if (u.sessionUpdate === 'tool_call') lastMessage.reset();
        if (direct && codex && u.sessionUpdate === 'tool_call' && u._meta?.is_mcp_tool_call === true) {
          const raw = u.rawInput as { server: string; tool: string; arguments?: Record<string, unknown> | null };
          mcpCalls.set(u.toolCallId, { name: `mcp__${raw.server}__${raw.tool}`, args: raw.arguments ?? {} });
        }
        if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') lastMessage.append(u.content.text);
        const kind = u.sessionUpdate === 'agent_message_chunk' ? 'message_chunk' : u.sessionUpdate === 'agent_thought_chunk' ? 'thought' : u.sessionUpdate === 'tool_call_update' ? 'tool_result' : u.sessionUpdate;
        input.onEvent(kind, u);
      })
      .onNotification('_yuan/usage', (v) => v, ({ params }) => {
        // 子 agent 每次模型请求报一次用量；别的工人发了也不认。
        if (!own || !initialized) return;
        const u = params as { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
        input.onEvent('usage', { tokens: u.total, input: u.input, cache_read: u.cacheRead, cache_write: u.cacheWrite, output: u.output });
      })
      .onNotification('_claude/sdkMessage', (v) => v, ({ params }) => {
        if (kind !== 'claude-agent-acp') return; // Codex 不该发 Claude 的 init/result；发了也不认，不让它冒充核验或用量。
        const p = params as { message?: Record<string, unknown> }; const m = p.message ?? params as Record<string, unknown>;
        if (m.type === 'result' && initialized && !invalid) {
          const usage = m.usage as Record<string, unknown> | undefined;
          const counts = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].map(key => usage?.[key]);
          if (typeof m.uuid === 'string' && !usageIds.has(m.uuid) && counts.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
            usageIds.add(m.uuid);
            const [inputTokens, output, cacheRead, cacheWrite] = counts as [number, number, number, number];
            input.onEvent('usage', { tokens: inputTokens + output + cacheRead + cacheWrite, input: inputTokens, cache_read: cacheRead, cache_write: cacheWrite, output });
          }
          return;
        }
        if (m.type === 'system' && m.subtype === 'api_retry') { upstream(upstreamRetry(typeof m.error_status === 'number' ? m.error_status : null)); return; }
        if (m.type === 'rate_limit_event') {
          const readings = claudeQuota(m.rate_limit_info as ClaudeRateLimit);
          if (readings.length > 0) input.onEvent('quota', readings);
          return;
        }
        if (m.type !== 'system' || m.subtype !== 'init') return;
        const valid = (model?: string | null) => direct ? validDirectInit(m, model) : validInit(m, model, !!input.tools, input.profile === 'native', 'default');
        if (!valid(input.model)) {
          // 只是模型对不上时单独说，元和主人一看就知道是点的模型这家用不了。
          const onlyModel = valid(null);
          invalid = new WorkerSafetyError(onlyModel ? `工人模型与派工不符：要 ${input.model}，实际 ${String(m.model)}` : '工人 init 与权限/工具/MCP/model 配置不符');
          input.onEvent('init_rejected', { reason: invalid.message });
          // 打个招呼不成没关系，下一步就是杀进程。
          void cancel().catch(() => {}).then(kill);
        } else { initialized = true; input.onEvent('init_verified', { permissionMode: m.permissionMode, tools: m.tools, model: m.model, sandbox: !open }); }
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        let cancelPermission = () => {};
        const cancelled = new Promise<{ allow: boolean; reason: string; cancelled: true }>(resolve => { cancelPermission = () => resolve({allow:false,reason:'回合已取消',cancelled:true}); });
        permissionCancels.add(cancelPermission);
        // Codex 的请求形状不同：先翻译成策略认识的 Bash/Edit，认不出的变未知工具（被拒）。
        const request = codex ? normalizeCodexPermission(params, input.cwd, open, mcpCalls.get(params.toolCall.toolCallId)) : params;
        const decision = await Promise.race([Promise.resolve(input.onPermission(request, initialized && !invalid)),cancelled]).finally(() => permissionCancels.delete(cancelPermission));
        if (decision.cancelled) return {outcome:{outcome:'cancelled' as const}};
        const allow = decision.allow && initialized && !invalid;
        // 第三方的选项不一定齐：没有「允许一次」就用「总是允许」，拒绝按 Codex 那样挑。
        const allowOption = params.options.find((o) => o.kind === 'allow_once') ?? (third ? params.options.find((o) => o.kind === 'allow_always') : undefined);
        const optionId = allow ? allowOption?.optionId : codex || third ? rejectOption(params.options) : params.options.find((o) => o.kind === 'reject_once')?.optionId;
        return optionId ? { outcome: { outcome: 'selected' as const, optionId } } : { outcome: { outcome: 'cancelled' as const } };
      });
    const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
    const agent = connection.agent;
    cancel = async () => {
      for (const pending of permissionCancels) pending();
      // 权限回复要排在 session/cancel 之前：工人回 cancelled 后进程就被杀，后发的回复可能送不到。
      await new Promise(resolve => setImmediate(resolve));
      if (sessionId && !exited) await agent.notify(methods.agent.session.cancel, { sessionId });
    };
    // 只对握手限时；工人 prompt 可长时间无输出，M2 不做 Watchdog。
    // 每步 60 秒：codex-acp 的 session/new 实测 3–12 秒，机器忙时更久，原来的 10 秒让派工连败 5 次。
    const startup = async <T>(promise: Promise<T>, step = 'initialize'): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([promise, exit.then(() => { throw new Error(`工人启动时退出（${step}）`); }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`工人握手超时（${step}）`)), this.options.startupTimeoutMs ?? 60000); })]); }
      finally { clearTimeout(timer); }
    };
    try {
      input.onSpawn(pid, processCommand);
      input.onProcessGroup?.(pid);
      // 主人自己的 Codex 配置常有它不认的旧项，每次起进程都警告；不开 notices，这些警告会混进回答正文。
      const clientCapabilities = (direct && codex ? { session: { notices: {} } } : {}) as ClientCapabilities;
      const init = await startup(agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo: { name: 'yuan', version: '0.2' } }));
      if (own && init.agentInfo?.name !== 'yuan-agent') {
        invalid = new WorkerSafetyError('子 agent 握手不对');
        input.onEvent('init_rejected', { reason: invalid.message, agent: init.agentInfo ?? null });
        throw invalid;
      }
      // 模型口按回合开：这一轮结束就关，进程里只拿到 socket 路径和一次性令牌。
      if (picked) llm = await openLlmPort(join(input.env.TMPDIR as string, 'llm.sock'), picked.spec, picked.apiKey, (error) => this.note('worker_llm_port_failed', error));
      if (codex && (init.agentInfo?.name !== CODEX_ACP_NAME || init.agentInfo.version !== CODEX_ACP_VERSION)) {
        invalid = new WorkerSafetyError('Codex 工人版本与锁定版本不符');
        input.onEvent('init_rejected', { reason: invalid.message, agent: init.agentInfo ?? null });
        throw invalid;
      }
      const mcpServers = workerMcpServers(input.tools);
      const caps = init.agentCapabilities;
      const dirs = third && caps?.sessionCapabilities?.additionalDirectories && this.options.dataDir && input.env.HOME ? readableDirs(this.options.dataDir, input.env.HOME) : [];
      const params = codex || third ? { cwd: input.cwd, mcpServers, ...(dirs.length > 0 && { additionalDirectories: dirs }) }
        // 子 agent 是元自己的代码，直接连本票的工具口，不起 MCP 桥。
        : own && picked && llm ? { cwd: input.cwd, mcpServers: [], _meta: { yuan: { sessions: agentSessionDir(this.options.dataDir as string), settings: settingsFile, spec: picked.spec, llm: { socket: llm.socket, token: llm.token }, ...(input.tools && { tools: input.tools }) } } }
        : { cwd: input.cwd, mcpServers, _meta: { claudeCode: { emitRawSDKMessages: [{ type: 'system', subtype: 'init' }, { type: 'system', subtype: 'api_retry' }, { type: 'result' }, { type: 'rate_limit_event' }], options: direct ? directOptions(input.model, input.effort) : sessionOptions(input.model, input.sandbox, input.profile === 'native', input.effort) } } };
      // 第三方只在它说支持时接着旧会话（resume，其次 load），否则开新的。
      const resume = third ? (caps?.sessionCapabilities?.resume ? 'resume' : caps?.loadSession ? 'load' : undefined) : 'resume';
      const resumeId = resume ? input.externalId : undefined;
      const refused = (error: unknown): never => { throw error instanceof RequestError ? new WorkerResumeError(`接不上这单原来的工人会话：${rpcErrorText(error)}`) : error; };
      const session = resumeId
        ? await (resume === 'load'
          ? startup(agent.request(methods.agent.session.load, { ...params, sessionId: resumeId }), 'session/load')
          : startup(agent.request(methods.agent.session.resume, { ...params, sessionId: resumeId }), 'session/resume')).catch(refused)
        : await startup(agent.request(methods.agent.session.new, params), 'session/new');
      // 第 355 条：ACP 规范里 session/resume 的响应不带 sessionId（codex-acp 2.5.0 实测如此）；没带就沿用原会话，带了必须一致。
      const returned = (session as { sessionId?: unknown }).sessionId;
      sessionId = resumeId && returned === undefined ? resumeId : typeof returned === 'string' ? returned : undefined;
      if (!sessionId || (resumeId && sessionId !== resumeId)) throw new WorkerSafetyError('工人返回的 sessionId 无效');
      input.onSession(sessionId);
      const reject = (reason: string, detail: Record<string, unknown> = {}) => { invalid = new WorkerSafetyError(reason); input.onEvent('init_rejected', { reason, ...detail }); return invalid; };
      if (third) {
        // 没点名就用它自己配的；点了就按 category 找选项设上，以它设完回报的为准。
        let options = (session as { configOptions?: ConfigOption[] | null }).configOptions;
        const set = async (category: string, value: string, fail: string, wrong: string) => {
          const o = configOptionOf(options, category);
          if (!o) throw reject(fail);
          try { options = (await startup(agent.request(methods.agent.session.setConfigOption, { sessionId: sessionId as string, configId: o.id, value }), category)).configOptions; }
          catch { throw reject(fail); }
          const now = configOptionOf(options, category)?.currentValue;
          if (now !== value) throw reject(wrong, { [category]: now ?? null });
        };
        if (input.model) await set('model', input.model, '无法设定工人模型', '工人模型与派工不符');
        if (input.effort) await set('thought_level', input.effort, '无法设定工人档位', '工人档位与派工不符');
        initialized = true;
        input.onEvent('init_verified', { agent: init.agentInfo?.name ?? input.agent, version: init.agentInfo?.version ?? null, model: configOptionOf(options, 'model')?.currentValue ?? input.model ?? null,
          effort: configOptionOf(options, 'thought_level')?.currentValue ?? input.effort ?? null, sandbox: false });
      } else if (codex) {
        // Codex 没有 init 消息：core 自己强制模式（沙盒档只读，open 档完全访问）和模型，以 agent 回报的当前值为准，对不上就不发任务。
        let mode: unknown;
        const want = open ? CODEX_OPEN_MODE : CODEX_MODE;
        try { mode = configValue(await startup(agent.request(methods.agent.session.setConfigOption, { sessionId, configId: 'mode', value: want }), 'mode'), 'mode'); }
        catch { throw reject(open ? '无法设定 Codex 工人完全访问模式' : '无法强制 Codex 工人只读模式'); }
        if (mode !== want) throw reject(open ? 'Codex 工人模式与完全访问配置不符' : 'Codex 工人模式与只读配置不符', { mode: mode ?? null });
        let model: unknown = null;
        if (input.model) {
          try { model = configValue(await startup(agent.request(methods.agent.session.setConfigOption, { sessionId, configId: 'model', value: input.model }), 'model'), 'model'); }
          catch { throw reject('无法设定 Codex 工人模型'); }
          if (model !== input.model) throw reject('Codex 工人模型与配置不符', { model: model ?? null });
        }
        // 档位已经在 CODEX_CONFIG 里，但 codex-acp 照单回显、不认的值也回（2.5.0 实测）；再设一次，以它设完回报的为准。
        let effort: unknown = null;
        if (input.effort) {
          try { effort = configValue(await startup(agent.request(methods.agent.session.setConfigOption, { sessionId, configId: 'reasoning_effort', value: input.effort }), 'reasoning_effort'), 'reasoning_effort'); }
          catch { throw reject('无法设定 Codex 工人档位'); }
          if (effort !== input.effort) throw reject('Codex 工人档位与派工不符', { effort: effort ?? null });
        }
        initialized = true;
        input.onEvent('init_verified', { agent: CODEX_ACP_NAME, version: CODEX_ACP_VERSION, mode, model, ...(input.effort && { effort }), sandbox: !open });
      } else if (own) {
        // 子 agent 是元自己的代码，没有模式可设：握手对得上、模型由 core 指定，就算核验过。
        initialized = true;
        input.onEvent('init_verified', { agent: 'yuan-agent', model: picked?.spec.model ?? null, ...(input.effort && { effort: input.effort }), sandbox: !open });
      } else {
        // 档位不在 init 消息里；session/new、session/resume 回的 configOptions 里有（2.1.330 实测：这个模型没有的档位回 default，不支持档位的模型没有这一项）。
        const effort = configValue(session, 'effort');
        if (input.effort && effort !== input.effort) {
          invalid = new WorkerSafetyError('工人档位与派工不符');
          input.onEvent('init_rejected', { reason: invalid.message, effort: effort ?? null });
          throw invalid;
        }
        const modeId = 'default';
        try { await startup(agent.request(methods.agent.session.setMode, { sessionId, modeId }), 'session/set_mode'); }
        catch { throw new WorkerSafetyError(`无法强制工人 ${modeId} 模式`); }
      }
      if (invalid) throw invalid;
      const prompt = agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: resumeId ? input.prompt : input.freshPrompt ?? input.prompt }] });
      const watch = input.agent === 'antigravity-acp' && env.HOME ? watchAntigravity(env.HOME, sessionId, upstream, undefined, (error) => this.note('worker_retry_watch_failed', error)) : undefined;
      const result: Promise<WorkerResult> = (async () => {
        try {
          const response = await Promise.race([prompt, exit.then(() => { throw invalid ?? new Error('工人进程退出且未收到 stop'); })]);
          if (invalid) throw invalid;
          if (!initialized) throw new WorkerSafetyError('工人没有发送可验证的 init');
          if (codex || third) {
            // 用量只认 prompt 回复里的数；拿不到就不记 usage 事件，卡上显示未计。codex-acp 的 inputTokens 已扣掉缓存。
            const u = (response as { usage?: { totalTokens?: unknown; inputTokens?: unknown; cachedReadTokens?: unknown; cachedWriteTokens?: unknown; outputTokens?: unknown } }).usage;
            const tokens = u?.totalTokens;
            const split = typeof u?.inputTokens === 'number' && typeof u.outputTokens === 'number'
              ? { input: u.inputTokens, cache_read: typeof u.cachedReadTokens === 'number' ? u.cachedReadTokens : 0, cache_write: typeof u.cachedWriteTokens === 'number' ? u.cachedWriteTokens : 0, output: u.outputTokens }
              : {};
            if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) input.onEvent('usage', { tokens, ...split });
          }
          // 子 agent 的模型额度走 API 报错，不从回复文字里猜。
          const quota = own ? null : third ? parseThirdQuota(lastMessage.text()) : codex ? parseCodexQuota(lastMessage.text()) : parseWorkerQuota(lastMessage.text());
          if (quota) throw new WorkerQuotaError(quota);
          if (response.stopReason !== 'cancelled' && watch?.gaveUp()) throw new WorkerUpstreamError('工人一直连不上模型，放弃了');
          return { stopReason: response.stopReason, lastMessage: lastMessage.text(), rawLastMessage: lastMessage.rawText(), hasUnmarkedQuestion: lastMessage.hasUnmarkedQuestion() };
        } catch (error) {
          // 核验不过杀的进程，「连接断了」可能比「进程退出」先到；不认回核验失败，就会当成断线再起一个工人。
          if (invalid) throw invalid;
          // 提示已到达但 ACP 随后断开/报错，也不能当作瞬时连接故障重试。
          const ok = initialized && !(error instanceof WorkerSafetyError);
          const rpcSaid = error instanceof RequestError ? rpcErrorText(error) : '';
          const quota = !ok ? null : own ? parseApiQuota(rpcSaid) : third ? parseThirdQuota(rpcSaid) ?? parseThirdQuota(lastMessage.text()) : codex ? codexQuotaFromError(error) ?? parseCodexQuota(lastMessage.text()) : parseWorkerQuota(lastMessage.text());
          if (quota) throw new WorkerQuotaError(quota);
          await explain(error);
          const said = withoutNotes(lastMessage.text()).trim();
          if (said && error instanceof Error && !(error instanceof WorkerSafetyError)) error.message += `；工人最后一句：${said.slice(-300)}`;
          throw retrying && error instanceof RequestError ? new WorkerUpstreamError(error.message) : error;
        } finally { watch?.stop(); llm?.close(); connection.close(); await kill(); }
      })();
      // result 的消费者在 runner 接手后注册，提前拒绝也不产生 unhandledRejection。
      void result.catch(() => {});
      return { pid, command: processCommand, result, cancel, kill };
      // 起不来时连接多半已经断了，cancel 失败不盖过真原因。
    } catch (error) { await cancel().catch(() => {}); llm?.close(); connection.close(); await kill(); if (!(error instanceof WorkerResumeError)) await explain(error); throw error; }
  }
}
