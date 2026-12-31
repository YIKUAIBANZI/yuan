// 前台大脑的 ACP 那条路：原生流式连不上时，同一家（Claude Code、Codex）退到它的官方 ACP 适配器；只会 ACP 的本机 agent（Hermes 等）也走这里。
// 和原生一样：每个渠道一个活进程一个会话，账本是真相，每轮只补会话没见过的那段；元的工具从本机 HTTP MCP 端点进来。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable';
import type { AuthMethod, ClientConnection, ContentBlock, InitializeResponse, NewSessionRequest, PromptResponse, SessionConfigOption } from '@agentclientprotocol/sdk/unstable';
import type { BrainAuthMethod, BrainId, Via } from '@yuan/shared';
import { noteFailure, providerFailure } from './failure.ts';
import { claudeSystem, cliSystem, imageData, LiveSessions, rotate, SessionStore, runTool, stableHash, toolNames, turnMessage, viewColumns, withBlindNote } from './cli.ts';
import type { CliBrainOptions } from './claude.ts';
import { codexHomeEnv } from './codex.ts';
import { cliEnv, reapStale, runOnce, STOP_GRACE_MS } from './proc.ts';
import { claudeLabel, ClaudeModels, INSTALL_CLAUDE } from './claude-models.ts';
import { ToolPort } from './tool-port.ts';
import { BUNDLED_CLI } from '../../platform/entry.ts';
import { platform } from '../../platform/index.ts';
import { evaluateToolCall, extractCommand } from '../../policy/pdp.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { zeroUsage } from './types.ts';
import type { Availability, BrainAbout, BrainFailure, BrainLogin, BrainModel, BrainOnce, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult, BrainWarm } from './types.ts';
import { adapterCommand, configOptionOf, configValues, type AgentCommand } from '../../workers/acp-adapter.ts';
import { codexInstall, rejectOption } from '../../workers/codex.ts';
import { resolveExecutable } from '../../workers/env.ts';
import { claudeQuota, usageQuota, type ClaudeRateLimit, type QuotaReading } from '../../workers/quota.ts';
import type { YuanTool } from '../types.ts';

/** 自带 ACP 的本机 agent：可执行文件、ACP 参数、没登录时让主人敲的那条。 */
export type AcpAgent = { id: BrainId; command: string; args: string[]; login: string; env?: Record<string, string> };
export type AcpBrainOptions = CliBrainOptions & { kind: 'claude' | 'codex' | AcpAgent; command?: AgentCommand };
// 只会 stdio MCP 的 agent 用它连到元的工具端点。
const BRIDGE = fileURLToPath(new URL('./mcp-bridge.mjs', import.meta.url));
const DEFAULT_MODEL: BrainModel = { id: '', label: '默认', efforts: [] };
const LOGIN_MS = 10 * 60_000;

function promptUsage(u: PromptResponse['usage']): BrainTurnResult['usage'] {
  const usage = zeroUsage();
  if (!u) return usage;
  const cacheRead = u.cachedReadTokens ?? 0;
  const cacheWrite = u.cachedWriteTokens ?? 0;
  return { ...usage, input: u.inputTokens, output: u.outputTokens, cacheRead, cacheWrite, totalTokens: u.inputTokens + u.outputTokens + cacheRead + cacheWrite };
}

const SAFE_ARG = /^[\w./:@+=-]+$/;
const shellQuote = (s: string) => SAFE_ARG.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
/** 主人粘贴进这个系统的终端就能跑的一行。 */
export function toPaste(words: string[], env: Record<string, string> = {}): string {
  if (platform.info.os === 'windows') return [...Object.entries(env).map(([k, v]) => `$env:${k}='${v.replaceAll("'", "''")}';`), platform.service.typed(words, '')].join(' ');
  return [...Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`), ...words.map(shellQuote)].join(' ');
}
const authErrorText = (error: unknown, stderr: string): string => {
  const e = error as { message?: string; data?: { message?: string } };
  const raw = (typeof e.data?.message === 'string' && e.data.message.trim())
    || (typeof e.message === 'string' && e.message.trim())
    || stderr.trim();
  return raw ? raw.slice(0, 300) : '登录没成';
};

/** used：这个会话发过消息没有；fresh：这个进程里新开的（没有系统提示能力时，不变段要塞进它的第一条消息）。 */
type Live = { pid: number; conn: ClientConnection; init: Promise<InitializeResponse>; exit: Promise<void>; dead: boolean; stderr: string;
  sessionId: string; stable: string; listed: string; fresh: boolean; used: boolean; options: SessionConfigOption[]; tools: YuanTool[]; turn?: Turn;
  call<T>(p: Promise<T>): Promise<T>; stop(): Promise<void> };
type Turn = { input: BrainTurnInput; resolve: (r: BrainTurnResult) => void; controller: AbortController; live?: Live;
  row: ReturnType<SessionStore['get']>; message: ReturnType<typeof turnMessage>; injected: number; text: string; lastText: string;
  open: boolean; sent: boolean; aborted: boolean; ended: boolean; restarted: boolean; usage: ReturnType<typeof zeroUsage>; quota: QuotaReading[];
  ids: Set<string>; requests: number; peakInput: number; used?: number; limited?: true; compacted?: true; timer?: NodeJS.Timeout };
type RawSdk = { type?: string; message?: { id?: string; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
  rate_limit_info?: ClaudeRateLimit };

/** 适配器报错只有三种值得区分：额度满了、没登录；其余按阶段算 spawn 或 other。 */
function classify(error: unknown, stderr: string): BrainFailure | undefined {
  const e = error as { code?: number; message?: string; data?: { errorKind?: string; codexErrorInfo?: string; message?: string } };
  const kind = e.data?.errorKind ?? e.data?.codexErrorInfo;
  if (kind === 'rate_limit' || kind === 'usageLimitExceeded' || kind === 'rateLimitExceeded') return 'rate_limit';
  if (e.code === -32000 || kind === 'authentication_failed' || kind === 'unauthorized') return 'auth';
  const text = `${e.message ?? ''}\n${e.data?.message ?? ''}\n${stderr}`;
  return /rate limit|usage limit|resource_exhausted|quota exceeded/i.test(text) ? 'rate_limit'
    : /not logged in|invalid api key|\/login|authentication required|\b401\b/i.test(text) ? 'auth' : undefined;
}

export class AcpBrain implements BrainProvider {
  readonly id: BrainId;
  readonly login?: (methodId?: string) => Promise<BrainLogin>;
  private readonly o: AcpBrainOptions;
  private readonly agent?: AcpAgent;
  private readonly store: SessionStore;
  private readonly live = new LiveSessions<Live>();
  private readonly active = new Map<Via, Turn>();
  private readonly background = new Set<() => Promise<void>>();
  private note(type: string, error: unknown): void { noteFailure(this.o.dataDir, type, error, { brain: this.id }); }
  private readonly port = new ToolPort({
    failed: (error) => this.note('brain_tool_port_failed', error),
    tools: (channel) => this.live.get(channel as Via)?.tools ?? [],
    call: async (channel, name, args) => {
      const t = this.active.get(channel as Via);
      return t && !t.aborted ? runTool(t.input, randomUUID(), name, args, t.controller.signal) : { text: '元没批', isError: true };
    },
  });
  private models?: Promise<BrainModel[]>;
  private readonly claudeModels?: ClaudeModels;
  readonly refreshModels?: () => Promise<BrainModel[]>;
  /** 通用 agent 握手的结果：元每轮开始都问一次，每次握手太慢；一轮起不来、没登录或探活时重问。 */
  private ready?: Promise<Availability>;
  /** 通用 agent 握手时自报的版本（initialize 的 agentInfo）和订阅档（如 _meta.antigravity.tier），不为它另起进程。 */
  private version?: string;
  private plan?: string;
  /** 正在跑的 ACP authenticate 会话：同一种登录方式复用，换方式或 close 时收掉。 */
  private signing?: { key: string; started: Promise<BrainLogin>; stop: () => Promise<void> };
  /** 最近一次 available_commands_update 报出的命令列表，供命令发现接口直接读取。 */
  private commandsList: { name: string; description: string; hint?: string }[] = [];
  constructor(options: AcpBrainOptions) {
    const { kind } = options;
    if (kind === 'claude') {
      const models = this.claudeModels = new ClaudeModels(() => this.loadModels());
      this.refreshModels = () => models.refresh();
    }
    this.o = options; if (typeof kind === 'object') { this.agent = kind; this.login = (methodId) => this.startLogin(kind, methodId); }
    this.id = typeof kind === 'object' ? kind.id : kind; this.store = new SessionStore(options.db, `${this.id}-acp`);
    const name = typeof kind === 'object' ? basename(kind.command) : kind === 'claude' ? 'claude-agent-acp' : 'codex-acp';
    for (const { channel, pid } of this.store.pids()) { reapStale(pid, name); this.store.setPid(channel, null); }
  }
  private bin(): string[] { return this.o.bin ?? [this.id]; }
  /** 两家适配器都只认环境里给的 CLI：Claude 的 SDK 自带二进制被 pnpm 忽略了，用系统 claude；Codex 用锁定版本那个。 */
  private launch(): AgentCommand & { env: NodeJS.ProcessEnv } {
    if (this.agent) return { command: this.agent.command, args: this.agent.args, env: cliEnv(this.o.env, this.agent.env ?? {}) };
    if (this.o.kind === 'claude') {
      const env = cliEnv(this.o.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_EXECUTABLE: resolveExecutable(this.bin()[0] ?? 'claude', this.o.env) });
      return { ...this.o.command ?? adapterCommand(), env };
    }
    const install = codexInstall();
    const env = codexHomeEnv(this.o.dataDir, this.o.env, { CODEX_PATH: install.binary, INITIAL_AGENT_MODE: 'read-only', NO_BROWSER: '1' });
    return { ...this.o.command ?? { command: process.execPath, args: [install.entry] }, env };
  }
  private cwd(channel: string): string { const cwd = join(this.o.dataDir, 'brain', `${this.id}-acp`, channel); mkdirSync(cwd, { recursive: true }); return cwd; }

  async detect(): Promise<Availability> {
    if (this.agent) return this.ready ??= this.handshake(this.agent);
    let login: string[]; let env: NodeJS.ProcessEnv;
    // 这里的错就是「起不来」：没装、版本不是锁定的那个。
    try { ({ env } = this.launch()); login = this.o.kind === 'claude' ? [...this.bin(), 'auth', 'status', '--json'] : [...this.o.bin ?? [codexInstall().binary], 'login', 'status']; }
    catch {
      if (this.o.kind === 'codex' && BUNDLED_CLI) return { ok: false, reason: '这份包不全，重新下载一份元', missing: true };
      return { ok: false, reason: '未安装', missing: true, command: this.o.kind === 'claude' ? INSTALL_CLAUDE : 'pnpm install' };
    }
    const r = await runOnce(login[0] ?? '', login.slice(1), env);
    // 和原生共用 CODEX_HOME，看板上那个登录按钮（原生的 login）登一次两条路都通。
    if (this.o.kind === 'codex') return r.code === 0 ? { ok: true } : { ok: false, reason: '未登录', login: true };
    let loggedIn = false;
    try { loggedIn = (JSON.parse(r.stdout) as { loggedIn?: boolean }).loggedIn === true; } catch { /* 非 JSON 输出没有可用登录确认。 */ }
    return loggedIn ? { ok: true } : { ok: false, reason: '未登录', command: 'claude' };
  }
  health(): Promise<Availability> { this.ready = undefined; return this.detect(); }
  about(): Promise<BrainAbout> {
    if (!this.agent) return Promise.resolve({});
    return Promise.resolve({ ...(this.version && { version: this.version }), ...(this.plan && { account: { plan: this.plan } }) });
  }
  /** 把 initialize 报出的 authMethods 转成看板能画的形状：terminal 带上解析后的绝对路径、参数和环境变量。 */
  private parseAuthMethods(init: InitializeResponse, agent: AcpAgent, resolved: string): BrainAuthMethod[] {
    const list = (init.authMethods ?? []) as AuthMethod[];
    return list.map((m): BrainAuthMethod => {
      const desc = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;
      if ('type' in m && m.type === 'terminal') {
        return { id: m.id, name: m.name, ...(desc && { description: desc }), type: 'terminal', command: toPaste([resolved, ...agent.args, ...(m.args ?? [])], m.env) };
      }
      return { id: m.id, name: m.name, ...(desc && { description: desc }), type: 'agent' };
    });
  }
  private authUnavailable(authMethods: BrainAuthMethod[], agent: AcpAgent): Availability {
    if (authMethods.length > 0) {
      const hasAgent = authMethods.some((m) => m.type === 'agent');
      return { ok: false, reason: '未登录', authMethods, ...(hasAgent && { login: true as const }) };
    }
    return { ok: false, reason: '未登录', ...(agent.login && { command: agent.login }) };
  }
  /** 通用 agent 没有统一的登录状态命令：先握手看 authMethods / auth.status，再开个会话，开得了就是登着。 */
  private async handshake(agent: AcpAgent): Promise<Availability> {
    let resolved: string;
    try { resolved = resolveExecutable(agent.command, this.o.env); } catch { this.ready = undefined; return { ok: false, reason: '未安装', missing: true }; }
    const live = this.spawn('_detect');
    const timer = setTimeout(() => void live.stop(), 30_000);
    let authMethods: BrainAuthMethod[] = [];
    try {
      const init = await live.init;
      authMethods = this.parseAuthMethods(init, agent, resolved);
      if (init.agentCapabilities?.auth?.status) {
        // 问不到登录状态不算错：下面开得了会话就是登着。
        const st = await live.call(live.conn.agent.request(methods.agent.auth.status, {})).catch(() => undefined);
        if (st?.state === 'unauthenticated') { this.ready = undefined; return this.authUnavailable(authMethods, agent); }
      }
      const created = await live.call(live.conn.agent.request(methods.agent.session.new, await this.sessionParams('_detect', '', init, false)));
      const tier = (created as { _meta?: { antigravity?: { tier?: { name?: unknown } } } })._meta?.antigravity?.tier?.name;
      if (typeof tier === 'string' && tier.trim()) this.plan = tier.trim();
      // 顺手在同一进程里读完模型列表，避免 Antigravity 这类冷启动较慢的 ACP 进程连续起两次把检测拖超时。
      const list = await this.readModels(live, created.sessionId, created.configOptions ?? []).catch((e: unknown) => { this.note('brain_models_failed', e); return []; });
      if (list.length) this.models = Promise.resolve(list);
      return { ok: true };
    } catch (e) {
      this.ready = undefined;
      this.note('brain_detect_failed', e);
      return classify(e, live.stderr) === 'auth' ? this.authUnavailable(authMethods, agent) : { ok: false, reason: '起不来' };
    } finally { clearTimeout(timer); await live.stop(); }
  }
  /** 协议层登录（ACP authenticate）：起一个专用进程走 agent 声明的登录方式，凭证完全由 agent 自己存，元不读。 */
  private async startLogin(agent: AcpAgent, methodId?: string): Promise<BrainLogin> {
    const key = methodId ?? '';
    if (this.signing) {
      if (this.signing.key === key) return this.signing.started;
      await this.signing.stop();
    }
    const live = this.spawn('_login');
    let failure: string | undefined;
    let settled = false;
    let resolveDone: (ok: boolean) => void = () => {};
    const done = new Promise<boolean>((r) => { resolveDone = r; });
    let stopping: Promise<void> | undefined;
    const stopLive = () => stopping ??= live.stop();
    const timer = setTimeout(() => { failure = '登录超时了'; finish(false); }, LOGIN_MS);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this.signing?.stop === stop) this.signing = undefined;
      resolveDone(ok);
      void stopLive();
    };
    const stop = async () => { failure ??= '登录已取消'; finish(false); await stopLive(); };
    const started = (async (): Promise<BrainLogin> => {
      try {
        const init = await live.init;
        const methodsList = (init.authMethods ?? []) as AuthMethod[];
        const chosen = methodId ? methodsList.find((m) => m.id === methodId) : methodsList.find((m) => !('type' in m && m.type === 'terminal'));
        if (!chosen || ('type' in chosen && chosen.type === 'terminal')) throw new Error('不支持这种登录方式');
        void live.call(live.conn.agent.request(methods.agent.authenticate, { methodId: chosen.id })).then(
          () => { this.ready = undefined; this.models = undefined; finish(true); },
          (e: unknown) => { failure = authErrorText(e, live.stderr); finish(false); },
        );
        return { done, error: () => failure };
      } catch (e) {
        failure = authErrorText(e, live.stderr);
        finish(false);
        throw e;
      }
    })();
    this.signing = { key, started, stop };
    return started;
  }

  // 列不出来多半是刚掉线：不缓存，下次再问。
  listModels(): Promise<BrainModel[]> {
    if (this.claudeModels) return this.claudeModels.list();
    return this.models ??= this.loadModels().then((m) => { if (!m.length) this.models = undefined; return m; },
      (e: unknown) => { this.models = undefined; this.note('brain_models_failed', e); throw e; });
  }
  availableCommands(): { name: string; description: string; hint?: string }[] {
    return this.commandsList;
  }
  clearCache(): void {
    this.claudeModels?.clear();
    this.models = undefined;
    this.ready = undefined;
  }
  private async readModels(live: Live, sessionId: string, initialOptions: SessionConfigOption[]): Promise<BrainModel[]> {
    let options = initialOptions;
    const model = configOptionOf(options, 'model');
    // 有的 agent（Hermes）不报模型选项，用它自己配的那个。
    if (!model && this.agent) return [DEFAULT_MODEL];
    const out: BrainModel[] = [];
    for (const v of configValues(model)) {
      const label = this.claudeModels ? claudeLabel(v.value, v.name, v.description) : v.name;
      let probed = options;
      if (model && v.value !== model.currentValue) {
        try {
          const next = (await live.call(live.conn.agent.request(methods.agent.session.setConfigOption,
            { sessionId, configId: model.id, value: v.value }))).configOptions;
          if (next) { options = next; probed = next; }
        } catch {
          // 这个型号切不过去：照样列出来，只是没有档位。
          out.push({ id: v.value, label, efforts: [] });
          continue;
        }
      }
      const effort = configOptionOf(probed, 'thought_level');
      const efforts = configValues(effort).map((e) => e.value).filter((e) => e !== 'default');
      const current = effort?.currentValue;
      out.push({ id: v.value, label, efforts, ...(typeof current === 'string' && efforts.includes(current) && { defaultEffort: current }) });
    }
    return out;
  }
  private async loadModels(): Promise<BrainModel[]> {
    const live = this.spawn('_models');
    // Claude 的档位要逐个切模型才报得出来，十几个模型要十几秒；这里只防适配器卡死。
    const timer = setTimeout(() => void live.stop(), 60_000);
    try {
      const init = await live.init;
      const s = await live.call(live.conn.agent.request(methods.agent.session.new, await this.sessionParams('_models', '', init, false)));
      return await this.readModels(live, s.sessionId, s.configOptions ?? []);
    } finally { clearTimeout(timer); await live.stop(); }
  }

  private async mcpServers(channel: string, init: InitializeResponse): Promise<NewSessionRequest['mcpServers']> {
    const url = await this.port.url(channel);
    // Claude、Codex 的适配器收 HTTP MCP；别家没报 mcpCapabilities.http 的只给 stdio，经桥接到同一个端点。
    const http = !this.agent || init.agentCapabilities?.mcpCapabilities?.http === true;
    return http ? [{ type: 'http', name: 'yuan', url, headers: [{ name: 'Authorization', value: `Bearer ${this.port.token}` }] }]
      : [{ name: 'yuan', command: process.execPath, args: [BRIDGE], env: [{ name: 'YUAN_MCP_URL', value: url }, { name: 'YUAN_MCP_TOKEN', value: this.port.token }] }];
  }
  private system(stable: string, tools: YuanTool[]): string { return this.o.kind === 'claude' ? claudeSystem(stable, tools) : cliSystem(stable); }
  private async sessionParams(channel: string, stable: string, init: InitializeResponse, persist: boolean, tools: YuanTool[] = [], background = false): Promise<NewSessionRequest> {
    const cap = init.agentCapabilities?.sessionCapabilities?.systemPrompt;
    return { cwd: this.cwd(channel), mcpServers: background ? [] : await this.mcpServers(channel, init),
      ...(cap && { systemPrompt: { mode: cap.mode?.override ? 'override' : 'append', content: [{ type: 'text', text: background ? stable : this.system(stable, tools) }] } }),
      // Claude 适配器的默认会读用户设置、开全部内置工具；这里和原生那条一样，只留元的 MCP 和搜它用的 ToolSearch；后台问答没有 MCP，全关。
      ...(this.o.kind === 'claude' && { _meta: { claudeCode: { emitRawSDKMessages: [{ type: 'assistant' }, { type: 'rate_limit_event' }],
        options: { tools: background ? [] : ['ToolSearch'], settingSources: [], strictMcpConfig: true, allowedTools: background ? [] : ['mcp__yuan__*', 'ToolSearch'], persistSession: persist,
          allowDangerouslySkipPermissions: false, promptSuggestions: false,
          extraArgs: { 'exclude-dynamic-system-prompt-sections': null, 'disable-slash-commands': null } } } } }) };
  }

  // 后台一次问答另起进程开新会话，和渠道的历史、工具及权限审批分开。
  async once(o: BrainOnce): Promise<{ text: string; usage: BrainTurnResult['usage'] } | null> {
    const deadline = AbortSignal.timeout(o.timeoutMs);
    const signal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline;
    if (signal.aborted) return null;
    const channel = 'background';
    const system = `${o.system}\n\n只用给出的内容回答，不调用工具。`;
    let text = '';
    let live: Live;
    try { live = this.spawn(channel, (delta) => { text += delta; }); } catch (e) { this.note('brain_once_failed', e); return null; }
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= live.stop().catch((e: unknown) => this.note('brain_stop_failed', e));
    const abort = () => { void stop(); };
    this.background.add(stop);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const init = await live.init;
      const params = await this.sessionParams(channel, system, init, false, [], true);
      const session = await live.call(live.conn.agent.request(methods.agent.session.new, params));
      live.sessionId = session.sessionId;
      live.options = session.configOptions ?? [];
      await this.configure(live, o.model, o.effort, true);
      const body = params.systemPrompt ? o.prompt : `${system}\n\n${o.prompt}`;
      const result = await live.call(live.conn.agent.request(methods.agent.session.prompt, { sessionId: live.sessionId, prompt: [{ type: 'text', text: body }] }));
      const refused = providerFailure(text);
      if (!signal.aborted && result.stopReason === 'end_turn' && text.trim() && !refused) return { text, usage: promptUsage(result.usage) };
      if (!signal.aborted) this.note('brain_once_failed', new Error(refused ? text.trim().slice(0, 200) : `没答完（${result.stopReason}）`));
      return null;
    } catch (e) {
      // 叫停是自己掐的，不算故障。
      if (!o.signal?.aborted) this.note('brain_once_failed', deadline.aborted ? new Error('超时被掐') : e);
      return null;
    } finally {
      signal.removeEventListener('abort', abort);
      await stop();
      this.background.delete(stop);
    }
  }

  /** 声明了 usage 命令的通用 agent（Antigravity 实测）：后台会话里发 /usage，回的 Markdown 交给 usageQuota 读。不调模型。 */
  async readQuota(): Promise<QuotaReading[]> {
    if (!this.agent) return [];
    const channel = 'quota';
    let text = '';
    let listed!: (names: string[]) => void;
    const commands = new Promise<string[]>((r) => { listed = r; });
    let live: Live;
    try { live = this.spawn(channel, (delta) => { text += delta; }, listed); } catch (e) { this.note('brain_quota_failed', e); return []; }
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= live.stop().catch((e: unknown) => this.note('brain_stop_failed', e));
    const timer = setTimeout(() => void stop(), 60_000);
    this.background.add(stop);
    try {
      const init = await live.init;
      const session = await live.call(live.conn.agent.request(methods.agent.session.new, await this.sessionParams(channel, '', init, false, [], true)));
      live.sessionId = session.sessionId;
      // 命令表在 session/new 之后才推来；10 秒没来或没有 usage，这家就不报额度。
      const names = await Promise.race([commands, new Promise<string[]>((r) => setTimeout(() => r([]), 10_000).unref())]);
      if (!names.includes('usage')) return [];
      const result = await live.call(live.conn.agent.request(methods.agent.session.prompt, { sessionId: live.sessionId, prompt: [{ type: 'text', text: '/usage' }] }));
      const quota = result.stopReason === 'end_turn' ? usageQuota(text) : [];
      // 换了写法就一条也认不出，页面只会停在旧读数上；原文记下来才查得到。
      if (quota.length === 0) this.note('brain_quota_failed', new Error(`/usage 没读出额度（${result.stopReason}）：${text}`));
      return quota;
    } catch (e) {
      this.note('brain_quota_failed', e);
      return [];
    } finally {
      clearTimeout(timer);
      await stop();
      this.background.delete(stop);
    }
  }

  /** 起一个适配器进程并握手；不进活会话表，调用方决定。 */
  private spawn(channel: string, backgroundText?: (text: string) => void, commands?: (names: string[]) => void): Live {
    const { command, args, env } = this.launch();
    const child = platform.proc.startGroup(command, args, { cwd: this.cwd(channel), env, stdio: ['pipe', 'pipe', 'pipe'] });
    // 写进已退出的进程会 EPIPE；结果由 exit 报。
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    const exit = new Promise<void>((r) => { child.once('exit', () => r()); child.once('error', () => r()); });
    const pid = child.pid ?? -1;
    const live = { pid, exit, dead: false, stderr: '', sessionId: '', stable: '', listed: '', fresh: false, used: false, options: [], tools: [],
      call: <T>(p: Promise<T>) => Promise.race([p, exit.then(() => { throw new Error(live.stderr || 'ACP 适配器退出了'); })]),
      stop: async () => { live.conn.close(); if (pid > 1) await platform.proc.terminate(pid, STOP_GRACE_MS); await exit; } } as unknown as Live;
    child.stderr.on('data', (c: string) => { live.stderr = (live.stderr + c).slice(-2000); });
    void exit.then(() => { live.dead = true; live.conn.close(); });
    const app = client({ name: 'yuan' })
      .onNotification(methods.client.session.update, ({ params }) => {
        const u = params.update;
        if (u.sessionUpdate === 'available_commands_update') {
          this.commandsList = u.availableCommands.map((c) => ({
            name: c.name,
            description: c.description ?? '',
            ...(c.input && typeof c.input === 'object' && 'hint' in c.input && typeof c.input.hint === 'string' && c.input.hint ? { hint: c.input.hint } : {}),
          }));
          commands?.(u.availableCommands.map((c) => c.name));
        }
        if (backgroundText) {
          if (params.sessionId === live.sessionId && u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') backgroundText(u.content.text);
          return;
        }
        const t = live.turn;
        if (!t || t.ended) return;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
          if (!t.open) { t.open = true; t.lastText = ''; t.input.onEvent({ type: 'message_start', role: 'assistant' }); }
          t.text += u.content.text; t.lastText += u.content.text; t.input.onEvent({ type: 'text', delta: u.content.text });
          return;
        }
        // Codex 每次模型请求报一次上下文占用；Claude 的请求数从原始 SDK 消息里数。
        if (u.sessionUpdate === 'usage_update' && this.o.kind === 'codex' && u.used !== t.used) { t.used = u.used; t.requests++; }
        if (u.sessionUpdate === 'tool_call') this.endMessage(t);
        // agent 自己压缩了会话：这一轮照常跑完，结账时记下，下一轮换新会话。
        if (u.sessionUpdate === 'compaction_update' && u.status === 'completed') t.compacted = true;
        t.input.onEvent({ type: 'activity' });
      })
      .onNotification('_claude/sdkMessage', (v) => v as { message?: RawSdk }, ({ params }) => {
        const t = live.turn; const m = params.message;
        if (!t || t.ended || !m || this.o.kind !== 'claude') return;
        if (m.type === 'rate_limit_event' && m.rate_limit_info) {
          t.quota.push(...claudeQuota(m.rate_limit_info));
          if (m.rate_limit_info.status === 'rejected') t.limited = true;
          return;
        }
        // 一次模型请求的每个内容块各发一条 assistant，id 相同；按 id 去重才是请求数。
        const id = m.message?.id; const u = m.message?.usage;
        if (m.type !== 'assistant' || !id || !u || t.ids.has(id)) return;
        t.ids.add(id); t.requests++;
        t.peakInput = Math.max(t.peakInput, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (backgroundText) return { outcome: { outcome: 'cancelled' as const } };
        const t = live.turn;
        const pick = (kind: string) => params.options.find((o) => o.kind === kind)?.optionId;
        const reject = this.o.kind === 'codex' || this.agent ? rejectOption(params.options) : pick('reject_once');
        const allow = pick('allow_once') ?? (this.agent ? pick('allow_always') : undefined);
        const select = (optionId?: string) => optionId ? { outcome: { outcome: 'selected' as const, optionId } } : { outcome: { outcome: 'cancelled' as const } };
        const raw = (params.toolCall.rawInput ?? {}) as Record<string, unknown>;
        const toolCallMeta = (params.toolCall as { _meta?: Record<string, unknown> })._meta;
        const toolName = (params.toolCall as { name?: string }).name ?? params.toolCall.title ?? params.toolCall.kind ?? '';
        const policy = this.o.policy?.() ?? getPermissionPolicy({ db: this.o.db });
        const verdict = evaluateToolCall({
          name: toolName,
          kind: params.toolCall.kind ?? undefined,
          rawInput: raw,
          meta: toolCallMeta,
          requestMeta: params._meta as Record<string, unknown> | undefined,
          cwd: this.cwd(channel),
          home: this.o.env.HOME,
        }, policy);
        // 统一 PDP：放行（含元自己的 MCP 工具、只读与常规写入）静默 allow_once；硬禁直接拒；其余才弹卡问主人。
        if (verdict.effect === 'allow') return select(allow);
        if (verdict.effect === 'deny') return select(reject);
        if (!t || t.aborted || !this.o.approve) return select(reject);
        const cmd = extractCommand(raw);
        const decision = await this.o.approve({ brain: this.id, channel: t.input.channel, turnId: t.input.turnId, tool: params.toolCall.title ?? params.toolCall.kind ?? '',
          detail: cmd ?? JSON.stringify(raw) }, t.controller.signal);
        return select(decision.allow ? allow : reject);
      });
    live.conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
    // 管道断了比 exit 事件早到：这时就不能再给下一轮用。
    void live.conn.closed.then(() => { live.dead = true; });
    // 报 session.compaction，两家适配器才用标准的 compaction_update 报压缩；通用 agent 另报 auth.terminal，让支持带外终端登录的 agent 报出完整参数。
    live.init = live.call(live.conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { session: { compaction: {} }, ...(this.agent && { auth: { terminal: true } }) }, clientInfo: { name: 'yuan', version: '1' } }));
    // 没人等握手的时候（预热被新一轮顶掉）也不能变成未处理的拒绝。
    void live.init.then((r) => { this.version = r.agentInfo?.version ?? this.version; }, () => {});
    return live;
  }
  /** 渠道的活进程；死了的从表里拿掉。 */
  private register(channel: Via, live: Live): void {
    this.live.set(channel, live);
    void live.exit.then(() => { if (this.live.get(channel) === live) { this.live.forget(channel); this.store.setPid(channel, null); } });
  }
  /** 接着 target 那段会话，接不上（或没有）就开新的；返回接上了没有。 */
  private async openSession(live: Live, channel: Via, target: string, stable: string): Promise<boolean> {
    const params = await this.sessionParams(channel, stable, await live.init, true, live.tools);
    live.stable = stableHash(stable); live.listed = toolNames(live.tools);
    if (target) {
      try {
        const r = await live.call(live.conn.agent.request(methods.agent.session.resume, { ...params, sessionId: target }));
        live.sessionId = target; live.options = r.configOptions ?? []; live.used = true; return true;
      } catch (e) { if (live.dead || classify(e, live.stderr)) throw e; this.note('brain_resume_failed', e); }
    }
    const r = await live.call(live.conn.agent.request(methods.agent.session.new, params));
    live.sessionId = r.sessionId; live.options = r.configOptions ?? []; live.fresh = true; live.used = false; return false;
  }
  /** 模型档位不在适配器报的列表里就用它的默认，不报错。 */
  private async configure(live: Live, model: string, effort?: string, required = false): Promise<void> {
    for (const [category, value] of [['model', model], ['thought_level', effort]] as const) {
      const o = configOptionOf(live.options, category);
      if (!value || o?.currentValue === value) continue;
      if (!o || !configValues(o).some((v) => v.value === value)) {
        if (required) throw new Error('没有这个型号或思考档位');
        continue;
      }
      live.options = (await live.call(live.conn.agent.request(methods.agent.session.setConfigOption, { sessionId: live.sessionId, configId: o.id, value }))).configOptions;
    }
  }

  /** 起好最近那个渠道的进程和会话等主人开口：不变段和账上记的一样就接着原会话，否则开空的。 */
  async warm(w: BrainWarm): Promise<void> {
    if (this.active.has(w.channel) || this.live.get(w.channel)) return;
    const live = this.spawn(w.channel); live.tools = w.tools; this.register(w.channel, live);
    const row = this.store.get(w.channel);
    const target = row && !rotate(row, stableHash(w.stable)) ? row.session_id : '';
    if (!await this.openSession(live, w.channel, target, w.stable) && target) this.store.drop(w.channel);
    await this.configure(live, w.model, w.effort);
    if (this.live.get(w.channel) !== live || this.active.has(w.channel)) return;
    if (this.store.get(w.channel)) this.store.setPid(w.channel, live.pid);
    this.live.idle(w.channel, () => this.store.setPid(w.channel, null));
  }

  startTurn(input: BrainTurnInput): BrainTurn {
    if (this.active.has(input.channel)) throw new Error('这个渠道已有一轮在跑');
    this.live.busy(input.channel);
    let resolve!: Turn['resolve'];
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const row = this.store.get(input.channel); const message = turnMessage(input, row);
    const t: Turn = { input, resolve, controller: new AbortController(), row, message, injected: 0, text: '', lastText: '', open: false, sent: false,
      aborted: false, ended: false, restarted: false, usage: zeroUsage(), quota: [], ids: new Set(), requests: 0, peakInput: 0 };
    this.active.set(input.channel, t);
    void this.begin(t);
    // 插话进不了 ACP 的这一轮：不认领，元会把没确认的插话留到下一轮。
    return { done, abort: () => this.abort(t), steer: () => {} };
  }
  private async begin(t: Turn): Promise<void> {
    const { input } = t; const channel = input.channel;
    const target = t.message.fresh ? '' : t.row?.session_id ?? '';
    let live = this.live.get(channel);
    // 只有正好是这段对话（或预热开的还没说过话的新会话）、同一份不变段和工具清单的进程能接着用；模型档位每轮现切。
    const reusable = live && !live.dead && live.stable === t.message.stable && live.listed === toolNames(input.tools) && (live.sessionId === target || (!target && live.fresh && !live.used));
    if (live && !reusable) { this.live.forget(channel); await live.stop(); live = undefined; }
    if (t.aborted) { this.finish(t, 'aborted'); return; }
    if (!live) { live = this.spawn(channel); this.register(channel, live); }
    live.tools = input.tools; live.turn = t; t.live = live;
    try {
      if (!live.sessionId && !await this.openSession(live, channel, target, input.prompt.stable) && target) {
        this.store.drop(channel); t.row = undefined; t.message = turnMessage(input, undefined);
      }
      await this.configure(live, input.model, input.effort);
    } catch (e) {
      if (!t.aborted) this.note('brain_turn_failed', e);
      this.finish(t, t.aborted ? 'aborted' : 'error', classify(e, live.stderr) ?? 'spawn'); return;
    }
    if (t.aborted) { this.finish(t, 'aborted'); return; }
    const init = await live.init;
    const caps = init.agentCapabilities?.sessionCapabilities?.systemPrompt;
    // 适配器报了 promptCapabilities.image 才发图块；没报就只给文字，正文后面补提示。
    const images = input.pending.flatMap((m) => m.images ?? []);
    const sees = init.agentCapabilities?.promptCapabilities?.image === true;
    const body = sees ? t.message.text : withBlindNote(t.message.text, images.length, input.standIn);
    const text = !caps && live.fresh && !live.used ? `${this.system(input.prompt.stable, input.tools)}\n\n${body}` : body;
    t.injected = (t.message.fresh ? 0 : t.row?.injected ?? 0) + text.length;
    t.sent = true; live.used = true; this.save(t);
    try {
      const r = await live.call(live.conn.agent.request(methods.agent.session.prompt, { sessionId: live.sessionId, prompt: [{ type: 'text', text },
        ...(sees ? images.map((i): ContentBlock => ({ type: 'image', data: imageData(i), mimeType: i.mime })) : [])] }));
      t.usage = promptUsage(r.usage);
      this.finish(t, r.stopReason === 'cancelled' || t.aborted ? 'aborted' : t.limited ? 'error' : 'finished', t.limited && 'rate_limit');
    } catch (e) {
      if (t.aborted) { this.finish(t, 'aborted'); return; }
      const failure = classify(e, live.stderr) ?? (t.limited && 'rate_limit');
      // 账上的会话适配器那边已经没了：丢掉，开新会话把整段历史重喂一次。
      if (!failure && !t.restarted && !t.message.fresh && !t.text && /no conversation found|session not found/i.test(`${(e as Error).message}\n${live.stderr}`)) {
        t.restarted = true; t.sent = false; this.store.drop(channel); t.row = undefined; t.message = turnMessage(input, undefined);
        this.live.forget(channel); live.turn = undefined; await live.stop(); await this.begin(t); return;
      }
      this.note('brain_turn_failed', e);
      this.finish(t, 'error', failure ?? 'other');
    }
  }
  private save(t: Turn): void {
    const live = t.live; if (!live?.sessionId) return;
    this.store.save(t.input.channel, { session_id: live.sessionId, seen_id: t.message.seen, seen_turn: t.row?.seen_turn ?? null, injected: t.injected,
      pid: this.live.get(t.input.channel) === live && live.pid > 1 ? live.pid : null, stable: t.message.stable, ...viewColumns(t.message, t.row, t.sent) });
  }
  private endMessage(t: Turn): void { if (t.open) { t.open = false; t.input.onEvent({ type: 'message_end' }); } }
  private finish(t: Turn, status: BrainTurnResult['status'], failure?: BrainFailure): void {
    if (t.ended) return;
    t.ended = true; clearTimeout(t.timer); t.controller.abort(); this.endMessage(t);
    if (failure === 'auth' || failure === 'spawn') this.ready = undefined;
    const channel = t.input.channel; const live = t.live;
    if (live?.turn === t) live.turn = undefined;
    const row = this.store.get(channel);
    // Codex 只报上下文占用 used，Claude 报每次请求的输入；都没报就沿用上一轮的。
    const real = this.o.kind === 'codex' ? t.used : t.peakInput || undefined;
    if (row && t.sent) this.store.save(channel, { ...row, ...(status === 'finished' && { seen_turn: t.input.turnId }), ...(real && { input_tokens: real }),
      ...(t.compacted && { seen_seq: null }) });
    this.active.delete(channel);
    if (live && this.live.get(channel) === live) this.live.idle(channel, () => this.store.setPid(channel, null));
    t.resolve({ status, text: t.text, lastText: t.lastText, usage: t.usage, stopReason: status === 'finished' ? 'stop' : status,
      ...(t.quota.length > 0 && { quota: t.quota }),
      ...(t.requests > 0 && { requests: t.requests, ...(t.peakInput > 0 && { peakInput: t.peakInput }) }),
      errorStatus: null, retry: status === 'error' && failure === 'other', ...(status === 'error' && { failure: failure ?? 'other' }) });
  }
  /** 先发 session/cancel 等它回 cancelled；宽限到点还没回就杀进程组，按停了算。 */
  private abort(t: Turn): void {
    if (t.ended || t.aborted) return;
    t.aborted = true; t.controller.abort();
    const live = t.live;
    // 连接可能刚好关了；到点照样停进程收尾。
    if (live?.sessionId && t.sent && !live.dead) void live.conn.agent.notify(methods.agent.session.cancel, { sessionId: live.sessionId }).catch(() => {});
    t.timer = setTimeout(() => {
      const l = this.live.forget(t.input.channel) ?? live; void l?.stop(); this.finish(t, 'aborted');
    }, STOP_GRACE_MS);
  }
  async close(): Promise<void> {
    const channels = this.live.channels();
    for (const t of this.active.values()) this.abort(t);
    await Promise.all([this.live.closeAll(), this.signing?.stop(), ...[...this.background].map((stop) => stop())]);
    for (const t of this.active.values()) this.finish(t, 'aborted');
    for (const channel of channels) this.store.setPid(channel, null);
    this.port.close();
  }
}
