import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { PermissionPolicy, Via } from '@yuan/shared';
import { evaluateCommand, evaluateToolCall } from '../../policy/pdp.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { noteFailure } from './failure.ts';
import { alwaysLoad, cliSystem, LiveSessions, SessionStore, runTool, turnMessage, viewColumns, withBlindNote } from './cli.ts';
import { cliEnv, reapStale, runOnce, startProc, STOP_GRACE_MS } from './proc.ts';
import type { Proc } from './proc.ts';
import { zeroUsage } from './types.ts';
import type { BrainImage } from '../attachments.ts';
import type { YuanTool } from '../types.ts';
import { codexQuota, type CodexRateLimits, type QuotaReading } from '../../workers/quota.ts';
import type { Usage } from '@earendil-works/pi-ai';
import type { Approver, Availability, BrainAbout, BrainFailure, BrainLogin, BrainModel, BrainOnce, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult, BrainWarm } from './types.ts';

export type CliBrainOptions = { dataDir: string; db: Database.Database; env: NodeJS.ProcessEnv; bin?: string[]; installation?: { bundled: boolean; local: () => string | undefined }; approve?: Approver; policy?: () => PermissionPolicy };
type CliError = { message: string; codexErrorInfo?: unknown; data?: { codexErrorInfo?: unknown } };
type Item = { id: string; type: string; changes?: { path: string }[] };
type Params = { threadId: string; turnId: string; itemId: string; item: Item; delta: string; tool: string; namespace?: string | null; arguments: unknown;
  callId: string; command?: string | string[]; reason?: string; grantRoot?: string; fileChanges?: Record<string, unknown>;
  permissions: Record<string, unknown>; error: CliError; willRetry?: boolean;
  turn: { id: string; status: string; error?: CliError }; tokenUsage: { last: CodexTokens; total?: CodexTokens }; rateLimits: CodexRateLimits };
// last.inputTokens 含缓存读写，拆分项要减出来。
type CodexTokens = { inputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number; outputTokens: number; totalTokens: number };
type Wire = { id?: number | string; method?: string; params: Params; result?: unknown; error?: CliError };
// codex exec --json 的事件行；input_tokens 含缓存读。
type ExecUsage = { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
type ExecEvent = { type: string; item?: { type: string; text?: string }; usage?: ExecUsage };
class CliFault extends Error {
  readonly failure: BrainFailure;
  constructor(failure: BrainFailure) { super(failure); this.failure = failure; }
}
function classify(error: CliError): BrainFailure {
  const info = error.codexErrorInfo ?? error.data?.codexErrorInfo;
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded' || /rate.?limit|usage limit|quota exceeded/i.test(error.message)) return 'rate_limit';
  return info === 'unauthorized' || /unauthorized|not logged in|authentication|invalid.*token|login required|sign in/i.test(error.message) ? 'auth' : 'other';
}
const LOGIN_MS = 10 * 60_000;
// Codex 把 mcp__ 开头的动态工具名留给自己，名字也只认字母数字、下划线、横线；有一个不合规整个 thread/start 就被拒。
// 外接工具换成 ext__ 前缀发过去，调用回来按同一规则在本轮工具里认回原名。
const codexName = (name: string) => name.startsWith('mcp__') ? `ext__${name.slice(5)}`.replace(/[^a-zA-Z0-9_-]/g, '_') : name;
/** 原名 → 发过去的名字。x.y 和 x_y 换完字符会撞，后来的加序号；本来就合规的先占名，再按名字排，同一份清单每轮结果一样。 */
function codexNames(tools: YuanTool[]): Map<string, string> {
  const legal = (name: string) => /^[\w-]+$/.test(name);
  const names = [...new Set(tools.map((t) => t.name))].sort((a, b) => Number(legal(b)) - Number(legal(a)) || (a < b ? -1 : 1));
  const plain = new Set(names.map(codexName));
  const taken = new Set<string>();
  return new Map(names.map((name) => {
    let sent = codexName(name);
    for (let i = 2; taken.has(sent); i++) if (!plain.has(`${codexName(name)}_${i}`)) sent = `${codexName(name)}_${i}`;
    taken.add(sent);
    return [name, sent];
  }));
}
const functionTool = (name: string, t: YuanTool) => ({ type: 'function', name, description: t.description, inputSchema: t.parameters });
type FunctionTool = ReturnType<typeof functionTool>;
type NamespaceTool = { type: 'namespace'; name: string; description: string; tools: (FunctionTool & { deferLoading: true })[] };
// 外接服务的命名空间都带 ext__ 前缀，撞不上这个。
const OWN = 'yuan';
// 不常驻的说明留到用时再加载；Codex 只收挂在命名空间下的延后工具，所以外接的按服务分组，元自带的归一组。
function deferredTools(tools: YuanTool[]): NamespaceTool[] {
  const groups = new Map<string, NamespaceTool>();
  const sent = codexNames(tools);
  for (const t of tools.filter((x) => !alwaysLoad(x.name))) {
    const [, server = ''] = t.name.split('__');
    const own = !t.name.startsWith('mcp__');
    const name = own ? OWN : codexName(`mcp__${server}`);
    const group = groups.get(name) ?? { type: 'namespace', name, tools: [],
      description: own ? '元自己少用的工具：改设置、存技能、翻记忆和忘掉、验收和合并、查来历和活动、派外部 AI。' : `外部服务 ${server} 的工具。` };
    group.tools.push({ ...functionTool(own ? t.name : (sent.get(t.name) as string).slice(name.length + 2), t), deferLoading: true });
    groups.set(name, group);
  }
  return [...groups.values()];
}
function dynamicTools(tools: YuanTool[]): (FunctionTool | NamespaceTool)[] {
  const sent = codexNames(tools);
  return [...tools.filter((t) => alwaysLoad(t.name)).map((t) => functionTool(sent.get(t.name) as string, t)), ...deferredTools(tools)];
}
// 命名空间的说明进不进请求随 Codex 版本变，不在这里列名字，它会当自己没有这些工具。
function codexSystem(stable: string, tools: YuanTool[]): string {
  const groups = deferredTools(tools).map((g) => `- ${g.name}：${g.tools.map((t) => t.name).join('、')}`);
  const listed = groups.length ? [`外部服务的工具和你自己少用的（${OWN} 那一组）没带说明，下面是名字，要用时先用 tool_search 找到再调；没找过，别说没有这个工具。`, ...groups].join('\n') : '';
  return cliSystem([listed, stable].filter(Boolean).join('\n\n'));
}
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];
type ModelEntry = { id: string; displayName: string; hidden?: boolean; supportedReasoningEfforts: (string | { reasoningEffort: string })[]; defaultReasoningEffort?: string; inputModalities?: string[] };
type ModelList = { data: ModelEntry[]; nextCursor?: string | null };
const MODEL_LIST_MAX_PAGES = 20;
const CONFIG = ['project_doc_max_bytes = 0', 'web_search = "disabled"',
  'include_apps_instructions = false', 'include_environment_context = false', 'include_permissions_instructions = false',
  'skills.include_instructions = false',
  '[features]', ...['shell_tool', 'unified_exec', 'memories', 'computer_use', 'browser_use', 'in_app_browser', 'apps', 'image_generation',
    'skill_search', 'tool_suggest', 'sleep_tool', 'goals', 'hooks', 'request_permissions_tool'].map((k) => `${k} = false`), ''].join('\n');

/** 原生和 ACP 两条路共用一个 CODEX_HOME：登录只做一次，内置工具都按同一份 config.toml 关掉。 */
export function codexHomeEnv(dataDir: string, env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = join(dataDir, 'brain', 'codex-home');
  mkdirSync(home, { recursive: true }); writeFileSync(join(home, 'config.toml'), CONFIG);
  return cliEnv(env, { CODEX_HOME: home, ...extra });
}

class CodexSession {
  readonly proc: Proc;
  readonly ready: Promise<void>;
  threadId = '';
  dead = false;
  receive: (m: Wire) => void = () => {};
  onExit: (failure: BrainFailure) => void = () => {};
  private initialized = false;
  private serial = 0;
  private readonly pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: CliFault) => void }>();
  constructor(bin: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.proc = startProc({ command: bin[0] ?? 'codex', args: [...bin.slice(1), 'app-server'], cwd, env, onMessage: (raw) => {
      const m = raw as Wire;
      if (m.id !== undefined && !m.method) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p?.reject(Object.assign(new CliFault(classify(m.error)), { message: m.error.message }));
        else p?.resolve(m.result);
      } else this.receive(m);
    } });
    void this.proc.exited.then(() => {
      this.dead = true;
      const failure = this.initialized ? 'other' : 'spawn';
      for (const p of this.pending.values()) p.reject(new CliFault(failure));
      this.pending.clear(); this.onExit(failure);
    });
    this.ready = this.call('initialize', { clientInfo: { name: 'yuan', title: '元', version: '1' }, capabilities: { experimentalApi: true } }).then(() => {
      this.initialized = true; this.proc.send({ method: 'initialized' });
    });
  }
  call<T>(method: string, params: unknown, accepted?: (v: T) => void): Promise<T> {
    if (this.dead) return Promise.reject(new CliFault(this.initialized ? 'other' : 'spawn'));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.serial; this.pending.set(id, { resolve: (v) => { accepted?.(v as T); resolve(v as T); }, reject });
      this.proc.send({ id, method, params });
    });
  }
  stop(): Promise<void> { return this.proc.stop(); }
}

export class CodexBrain implements BrainProvider {
  readonly id = 'codex' as const;
  private readonly o: CliBrainOptions;
  private readonly bin: string[];
  private readonly store: SessionStore;
  private readonly live = new LiveSessions<CodexSession>();
  private readonly active = new Map<Via, { abort: () => void; done: Promise<BrainTurnResult> }>();
  private models?: Promise<BrainModel[]>;
  /** model/list 报的各模型收什么输入；列表里没有的模型当能看图。listed：问过了，不再问。 */
  private readonly modalities = new Map<string, string[]>();
  private listed = false;
  /** detect 顺手认出的登录方式（「Logged in using ChatGPT」），about 直接给。 */
  private plan?: string;
  private signing?: { session: CodexSession; started: Promise<BrainLogin> };
  constructor(options: CliBrainOptions) {
    this.o = options; this.bin = options.bin ?? ['codex']; this.store = new SessionStore(options.db, 'codex');
    for (const { channel, pid } of this.store.pids()) { reapStale(pid, basename(this.bin[0] ?? 'codex')); this.store.setPid(channel, null); }
  }
  private env(): NodeJS.ProcessEnv { return codexHomeEnv(this.o.dataDir, this.o.env); }
  private spawn(channel: string): CodexSession {
    const cwd = join(this.o.dataDir, 'brain', 'codex', channel); mkdirSync(cwd, { recursive: true });
    return new CodexSession(this.bin, cwd, this.env());
  }
  private note(type: string, error: unknown): void { noteFailure(this.o.dataDir, type, error, { brain: this.id }); }
  async detect(): Promise<Availability> {
    const env = this.env();
    const r = await runOnce(this.bin[0] ?? 'codex', [...this.bin.slice(1), 'login', 'status'], env);
    this.plan = r.code === 0 && /logged in using chatgpt/i.test(r.stdout + r.stderr) ? 'ChatGPT' : undefined;
    return r.spawnError === 'ENOENT' ? { ok: false, reason: '未安装', command: 'npm i -g @openai/codex', missing: true }
      : r.code === 0 ? { ok: true } : { ok: false, reason: '未登录', login: true };
  }
  async about(): Promise<BrainAbout> {
    const read = async (command: string, args: string[]) => {
      const r = await runOnce(command, [...args, '--version'], this.env(), 4000);
      return r.code === 0 ? /^(?:codex(?:-cli)?\s+)?v?(\d+\.\d+\.\d+[\w.+-]*)\s*$/i.exec(r.stdout.trim())?.[1] : undefined;
    };
    const command = this.bin[0] ?? 'codex';
    const install = this.o.installation;
    const path = install?.local();
    const [version, other] = await Promise.all([read(command, this.bin.slice(1)), path && path !== command ? read(path, []) : undefined]);
    const codex = install && {
      source: install.bundled ? 'bundled' as const : 'local' as const, command, verify: 'pnpm --filter @yuan/core verify:codex',
      bundled: install.bundled ? version ?? '无法核实' : null,
      local: path ? (path === command ? version : other) ?? '无法核实' : null,
    };
    return { ...(codex && { codex }), ...(version && { version }), ...(this.plan && { account: { plan: this.plan } }) };
  }
  /** 一键登录：官方 app-server 在元自己的 CODEX_HOME 里走 ChatGPT 登录，看板只拿授权页地址；凭证由 Codex 自己写，元不读。
   * 再点一次给同一个地址；十分钟没登完就收掉，回调端口不一直占着。 */
  login(): Promise<BrainLogin> {
    if (this.signing) return this.signing.started;
    const session = this.spawn('login');
    let finish: (ok: boolean) => void = () => {};
    const done = new Promise<boolean>((r) => { finish = r; });
    session.receive = (m) => { if (m.method === 'account/login/completed') finish((m.params as { success?: boolean }).success === true); };
    session.onExit = () => finish(false);
    const timer = setTimeout(() => finish(false), LOGIN_MS);
    void done.then(async () => { clearTimeout(timer); this.signing = undefined; this.models = undefined; await session.stop(); });
    const started = session.ready.then(() => session.call<{ authUrl: string }>('account/login/start', { type: 'chatgpt' }))
      .then((r) => ({ url: r.authUrl, done }), (e: unknown) => { finish(false); throw e; });
    this.signing = { session, started };
    return started;
  }
  health(): Promise<Availability> { return this.detect(); }
  // codex exec 没有单独的系统提示入口，规格和正文空一行拼在一起从标准输入进。
  async once(o: BrainOnce): Promise<{ text: string; usage: Usage } | null> {
    const cwd = join(this.o.dataDir, 'brain', 'codex', 'background'); mkdirSync(cwd, { recursive: true });
    const r = await runOnce(this.bin[0] ?? 'codex', [...this.bin.slice(1), 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
      ...(o.model ? ['-m', o.model] : []), ...(o.effort ? ['-c', `model_reasoning_effort=${o.effort}`] : []), '-'], this.env(), o.timeoutMs,
    { input: `${o.system}\n\n${o.prompt}`, cwd, ...(o.signal && { signal: o.signal }) });
    let text: string | undefined; let tokens: ExecUsage | undefined;
    for (const line of r.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      let m: ExecEvent;
      try { m = JSON.parse(line) as ExecEvent; } catch { continue; } // 夹在 JSON 行里的普通输出，不是事件。
      if (m.type === 'item.completed' && m.item?.type === 'agent_message' && typeof m.item.text === 'string') text = m.item.text;
      if (m.type === 'turn.completed') tokens = m.usage ?? {};
    }
    if (text === undefined || !tokens) {
      if (!o.signal?.aborted) this.note('brain_once_failed', new Error(r.code === null && !r.spawnError ? '超时被掐' : `${r.spawnError ?? r.code} ${(r.stderr.trim() || r.stdout.trim()).slice(-200)}`));
      return null;
    }
    const cached = tokens.cached_input_tokens ?? 0;
    const usage = { ...zeroUsage(), input: (tokens.input_tokens ?? 0) - cached, cacheRead: cached, output: tokens.output_tokens ?? 0 };
    return { text, usage: { ...usage, totalTokens: usage.input + usage.cacheRead + usage.output } };
  }
  // 列不出来多半是刚掉线：不缓存，下次再问。
  listModels(): Promise<BrainModel[]> {
    return this.models ??= this.loadModels().then((m) => { if (!m.length) this.models = undefined; return m; },
      (e: unknown) => { this.models = undefined; throw e; });
  }
  clearCache(): void {
    this.models = undefined;
    this.listed = false;
    this.modalities.clear();
  }
  private async fetchModelList(s: CodexSession): Promise<ModelEntry[]> {
    const seen = new Set<string>();
    const cursors = new Set<string>();
    const out: ModelEntry[] = [];
    let cursor: string | undefined;
    let includeHidden = true;
    for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
      const params: Record<string, unknown> = { ...(includeHidden && { includeHidden: true }), ...(cursor && { cursor }) };
      let r: ModelList;
      try {
        r = await s.call<ModelList>('model/list', params);
      } catch (e) {
        // 旧版 codex 拒收 includeHidden 参数时回退 {} 重试首页。
        if (includeHidden && page === 0 && !cursor && !s.dead && !(e instanceof CliFault && (e.failure === 'auth' || e.failure === 'spawn'))) {
          includeHidden = false;
          r = await s.call<ModelList>('model/list', {});
        } else {
          throw e;
        }
      }
      for (const m of r.data) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
      const next = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!next || cursors.has(next)) break;
      cursors.add(next);
      cursor = next;
    }
    return out;
  }
  private loadModels(): Promise<BrainModel[]> {
    return (async () => {
      const s = this.spawn('models');
      const timer = setTimeout(() => s.proc.kill(), 15_000);
      try {
        await s.ready;
        const list = await this.fetchModelList(s);
        this.noteModalities(list);
        return list.map((m) => ({
          id: m.id,
          label: m.displayName,
          efforts: m.supportedReasoningEfforts.map((e) => typeof e === 'string' ? e : e.reasoningEffort),
          ...(m.defaultReasoningEffort && { defaultEffort: m.defaultReasoningEffort }),
          ...(m.hidden === true && { hidden: true as const }),
        }));
      } finally { clearTimeout(timer); await s.stop(); }
    })();
  }
  /** 现问一次额度（设置里点刷新时）。没登录、起不来都当没读到。 */
  async readQuota(): Promise<QuotaReading[]> {
    const s = this.spawn('quota');
    const timer = setTimeout(() => s.proc.kill(), 15_000);
    try {
      await s.ready;
      return codexQuota((await s.call<{ rateLimits: CodexRateLimits }>('account/rateLimits/read', undefined)).rateLimits);
    } catch (e) { this.note('brain_models_failed', e); return []; } finally { clearTimeout(timer); await s.stop(); }
  }
  private noteModalities(list: ModelEntry[]): void { this.listed = true; for (const m of list) if (m.inputModalities) this.modalities.set(m.id, m.inputModalities); }
  /** 文字后面跟本地图；当前模型看不了图就不给图，正文后面补提示。没列过模型时现问一次这条会话。 */
  private async userInput(s: CodexSession, model: string, text: string, images: BrainImage[] = [], standIn?: string) {
    if (!images.length) return textInput(text);
    if (!this.listed) this.noteModalities(await this.fetchModelList(s));
    const blind = this.modalities.get(model)?.includes('image') === false;
    return blind ? textInput(withBlindNote(text, images.length, standIn)) : [...textInput(text), ...images.map((i) => ({ type: 'localImage', path: i.path }))];
  }
  /** 只起进程、做完 initialize；开线程还是接旧线程要看这一轮是不是新会话，留给那一轮。 */
  async warm(w: BrainWarm): Promise<void> {
    if (this.active.has(w.channel) || this.live.get(w.channel)) return;
    const s = this.spawn(w.channel); this.live.set(w.channel, s);
    s.onExit = () => { if (this.live.get(w.channel) === s) { this.live.forget(w.channel); this.store.setPid(w.channel, null); } };
    this.store.setPid(w.channel, s.proc.pid);
    await s.ready;
    if (this.live.get(w.channel) === s && !this.active.has(w.channel)) this.live.idle(w.channel, () => this.store.setPid(w.channel, null));
  }
  async close(): Promise<void> {
    const channels = this.live.channels();
    const turns = [...this.active.values()];
    for (const turn of turns) turn.abort();
    await this.live.closeAll();
    await Promise.all(turns.map((turn) => turn.done));
    for (const channel of channels) this.store.setPid(channel, null);
    await this.signing?.session.stop();
  }
  startTurn(input: BrainTurnInput): BrainTurn {
    const channel = input.channel; this.live.busy(channel);
    // 工具清单只在 thread/start 时给，thread/resume 带不了：清单里的名字变了也算不变段变了，换新会话，不然新加的工具这条线程一直调不到。
    const keyed = { ...input, prompt: { ...input.prompt, stable: [input.prompt.stable, ...input.tools.map((t) => t.name).sort()].join('\n') } };
    let row = this.store.get(channel), message = turnMessage(keyed, row), seen = message.seen;
    let s: CodexSession | undefined, turnId = '', text = '', lastText = '', open = false, settled = false, aborted = false, sent = false;
    let injected = message.fresh ? 0 : row?.injected ?? 0, timer: NodeJS.Timeout | undefined;
    const controller = new AbortController(), usage = zeroUsage(), files = new Map<string, string>(), quota: QuotaReading[] = [];
    let seenTotal: number | undefined, requests = 0, peakInput = 0, compacted = false;
    let resolve!: (r: BrainTurnResult) => void;
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const endMessage = () => { if (open) { input.onEvent({ type: 'message_end' }); open = false; } };
    const finish = async (status: BrainTurnResult['status'], failure?: BrainFailure) => {
      if (settled) return;
      settled = true; clearTimeout(timer); controller.abort(); endMessage(); this.active.delete(channel);
      if (s?.threadId) this.store.save(channel, { session_id: s.threadId, seen_id: sent ? seen : row?.seen_id ?? null,
        seen_turn: status === 'finished' ? input.turnId : row?.seen_turn ?? null, injected, pid: s.dead ? null : s.proc.pid, stable: message.stable,
        ...viewColumns(message, row, sent, peakInput, compacted) });
      if (s && (s.dead || status === 'aborted' || !s.threadId)) {
        this.live.forget(channel); this.store.setPid(channel, null);
        if (!s.dead) await s.stop();
      } else this.live.idle(channel, () => this.store.setPid(channel, null));
      resolve({ status, text, lastText, stopReason: status, usage, quota, errorStatus: null, retry: status === 'error' && failure === 'other', ...(failure && { failure }),
        ...(requests > 0 && { requests, peakInput }) });
    };
    const interrupt = () => {
      // 这一轮可能刚好自己结束了；到点照样收尾。
      if (s && turnId && !s.dead) void s.call('turn/interrupt', { threadId: s.threadId, turnId }).catch(() => {});
    };
    const abort = () => {
      if (settled || aborted) return;
      aborted = true; controller.abort(); interrupt();
      timer = setTimeout(() => { s?.proc.kill(); void finish('aborted'); }, STOP_GRACE_MS);
    };
    this.active.set(channel, { abort, done });
    const serve = async (m: Wire) => {
      if (!s || m.id === undefined) return;
      const p = m.params, method = m.method ?? '';
      let result: unknown;
      if (method === 'item/tool/call') {
        // 旧会话的外接工具是平铺的，没有命名空间；拼起来两种是同一个名字。元自带的挂在命名空间下也还是原名。
        const called = p.namespace && p.namespace !== OWN ? `${p.namespace}__${p.tool}` : p.tool;
        const r = await runTool(input, p.callId, [...codexNames(input.tools)].find(([, sent]) => sent === called)?.[0] ?? called, p.arguments, controller.signal);
        result = { contentItems: [{ type: 'inputText', text: r.text }, ...(r.images ?? []).map((i) => ({ type: 'inputImage', imageUrl: `data:${i.mimeType};base64,${i.data}` }))], success: !r.isError };
      } else if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'execCommandApproval', 'applyPatchApproval'].includes(method)) {
        const commandText = Array.isArray(p.command) ? p.command.join(' ') : p.command;
        const detail = commandText ?? files.get(p.itemId) ??
          (p.fileChanges ? Object.keys(p.fileChanges).join(', ') : undefined) ?? p.grantRoot ?? p.reason ?? JSON.stringify(p.permissions ?? {});
        const policy = this.o.policy?.() ?? getPermissionPolicy({ db: this.o.db });
        const verdict = commandText
          ? evaluateCommand(commandText, policy, { home: this.o.env.HOME })
          : method.includes('fileChange') || method.includes('Patch')
            ? evaluateToolCall({ kind: 'edit' }, policy)
            : { effect: 'ask' as const, reason: '权限申请' };
        const answer = verdict.effect === 'allow'
          ? { allow: true, reason: verdict.reason }
          : verdict.effect === 'deny'
            ? { allow: false, reason: `权限策略禁止：${verdict.reason}` }
            : await this.o.approve?.({ brain: 'codex', channel, turnId: input.turnId, tool: method, detail }, controller.signal) ?? { allow: false, reason: '元没批' };
        result = method === 'item/permissions/requestApproval' ? { permissions: answer.allow ? Object.fromEntries(Object.entries(p.permissions).filter(([, v]) => v != null)) : {}, scope: 'turn' }
          : method.endsWith('/requestApproval') ? { decision: answer.allow ? 'accept' : 'decline' }
            : { decision: answer.allow ? 'approved' : { denied: { rejection: answer.reason } } };
      } else { s.proc.send({ id: m.id, error: { code: -32601, message: '未知请求' } }); return; }
      if (!settled) s.proc.send({ id: m.id, result });
    };
    const receive = (m: Wire) => {
      if (settled) return;
      if (m.id !== undefined) { void serve(m).catch((e: unknown) => { this.note('brain_request_failed', e); s?.proc.send({ id: m.id, error: { code: -32603, message: '元处理失败' } }); }); return; }
      const p = m.params;
      if (!p || (p.threadId && p.threadId !== s?.threadId) || (turnId && p.turnId && p.turnId !== turnId)) return;
      if (m.method === 'turn/started') { turnId = p.turn.id; if (aborted) interrupt(); }
      else if (m.method === 'item/started' && p.item.type === 'agentMessage') {
        endMessage(); lastText = ''; open = true; input.onEvent({ type: 'message_start', role: 'assistant' });
      } else if (m.method === 'item/agentMessage/delta') {
        if (!open) { lastText = ''; open = true; input.onEvent({ type: 'message_start', role: 'assistant' }); }
        text += p.delta; lastText += p.delta; input.onEvent({ type: 'text', delta: p.delta });
      } else if (m.method === 'item/completed' && p.item.type === 'agentMessage') endMessage();
      else if (m.method === 'thread/tokenUsage/updated') {
        // 一轮里每次模型请求报一次 last；total 没变的是重报，不重复累加。
        const { last, total } = p.tokenUsage;
        if (total === undefined || total.totalTokens !== seenTotal) {
          seenTotal = total?.totalTokens;
          const cacheRead = last.cachedInputTokens ?? 0, cacheWrite = last.cacheWriteInputTokens ?? 0;
          usage.input += Math.max(0, last.inputTokens - cacheRead - cacheWrite); usage.cacheRead += cacheRead; usage.cacheWrite += cacheWrite;
          usage.output += last.outputTokens; usage.totalTokens += last.totalTokens;
          requests++; peakInput = Math.max(peakInput, last.inputTokens);
        }
      } else if (m.method === 'account/rateLimits/updated') quota.push(...codexQuota(p.rateLimits)); else if (m.method === 'turn/completed') {
        const status = aborted || p.turn.status === 'interrupted' ? 'aborted' : p.turn.status === 'completed' ? 'finished' : 'error';
        void finish(status, status === 'error' ? classify(p.turn.error ?? { message: '' }) : undefined);
      } else if (m.method === 'error' && !('willRetry' in p)) void finish(aborted ? 'aborted' : 'error', aborted ? undefined : classify(p.error));
      else {
        if (m.method === 'item/started' && p.item.type === 'fileChange') files.set(p.item.id, (p.item.changes ?? []).map((c) => c.path).join(', '));
        // Codex 自己压缩了线程，下一轮换新会话。新版报 contextCompaction 条目，旧版只报 thread/compacted；本机装的 codex 版本不定，两个都认。
        if (m.method === 'thread/compacted' || (m.method === 'item/completed' && p.item.type === 'contextCompaction')) compacted = true;
        input.onEvent({ type: 'activity' });
      }
    };
    void (async () => {
      // 还没开线程的（预热起的）进程留着给新会话用。
      if (message.fresh && this.live.get(channel)?.threadId) await this.live.forget(channel)?.stop();
      if (settled) return;
      if (aborted) { await finish('aborted'); return; }
      s = this.live.get(channel) ?? this.spawn(channel); this.live.set(channel, s);
      s.receive = receive; s.onExit = (failure) => {
        if (!settled) void finish(aborted ? 'aborted' : 'error', aborted ? undefined : failure);
        else if (this.live.get(channel) === s) { this.live.forget(channel); this.store.setPid(channel, null); }
      };
      this.store.setPid(channel, s.proc.pid);
      await s.ready;
      if (settled) return;
      const params = { model: input.model, cwd: join(this.o.dataDir, 'brain', 'codex', channel), approvalPolicy: 'on-request', sandbox: 'read-only',
        baseInstructions: codexSystem(input.prompt.stable, input.tools) };
      if (!s.threadId) {
        let response: { thread: { id: string } };
        try {
          response = await s.call(message.fresh ? 'thread/start' : 'thread/resume', message.fresh ? { ...params, dynamicTools: dynamicTools(input.tools) } : { ...params, threadId: row?.session_id });
        } catch (e) {
          if (message.fresh || !(e instanceof CliFault) || !/((thread|session|rollout).*(not found|missing|does not exist)|no (saved )?(thread|session|rollout))/i.test(e.message)) throw e;
          this.store.drop(channel); row = undefined; message = turnMessage(keyed, undefined); seen = message.seen; injected = 0;
          response = await s.call('thread/start', { ...params, dynamicTools: dynamicTools(input.tools) });
        }
        s.threadId = response.thread.id;
      }
      const items = await this.userInput(s, input.model, message.text, input.pending.flatMap((m) => m.images ?? []), input.standIn);
      if (settled) return;
      this.store.save(channel, { session_id: s.threadId, seen_id: row?.seen_id ?? null, seen_turn: row?.seen_turn ?? null, injected, pid: s.proc.pid, stable: message.stable,
        ...viewColumns(message, row, false) });
      if (aborted) { await finish('aborted'); return; }
      sent = true; injected += message.text.length;
      const r = await s.call<{ turn: { id: string } }>('turn/start', { threadId: s.threadId, input: items, model: input.model, ...(input.effort && { effort: input.effort }) });
      turnId = r.turn.id; if (aborted && !settled) interrupt();
    })().catch((e: unknown) => { if (!aborted) this.note('brain_turn_failed', e); void finish(aborted ? 'aborted' : 'error', aborted ? undefined : e instanceof CliFault ? e.failure : 'other'); });
    return { done, abort, steer: (id, value, _at, images) => {
      if (!s || !turnId || settled || aborted) return;
      const session = s;
      // 回包与结束通知可能在同一个 stdout 块里，确认必须先于该轮结账。
      void this.userInput(session, input.model, value, images, input.standIn).then((items) => session.call('turn/steer', { threadId: session.threadId, expectedTurnId: turnId, input: items }, () => {
        if (!settled) { seen = id; injected += value.length; input.onEvent({ type: 'message_end', steerId: id }); }
      })).catch((e: unknown) => this.note('brain_steer_failed', e));
    } };
  }
}
