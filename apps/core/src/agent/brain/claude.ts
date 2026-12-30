import { claudeLabel, ClaudeModels, INSTALL_CLAUDE } from './claude-models.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { PermissionPolicy, Via } from '@yuan/shared';
import { evaluateToolCall, extractCommand } from '../../policy/pdp.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { claudeSystem, imageData, LiveSessions, rotate, SessionStore, runTool, stableHash, toolNames, toolSpecs, turnMessage, viewColumns } from './cli.ts';
import type { SessionRow } from './cli.ts';
import { cliEnv, cliVersion, reapStale, runOnce, startProc, STOP_GRACE_MS } from './proc.ts';
import type { Proc } from './proc.ts';
import type { ToolOutcome } from './tool-port.ts';
import { zeroUsage } from './types.ts';
import { noteFailure, providerFailure } from './failure.ts';
import { claudeQuota, claudeUsageQuota, type ClaudeRateLimit, type ClaudeUsage, type QuotaReading } from '../../workers/quota.ts';
import type { BrainImage } from '../attachments.ts';
import type { YuanTool } from '../types.ts';
import type { Usage } from '@earendil-works/pi-ai';
import type { Approver, Availability, BrainAbout, BrainFailure, BrainModel, BrainOnce, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult, BrainWarm } from './types.ts';

export type CliBrainOptions = { dataDir: string; db: Database.Database; env: NodeJS.ProcessEnv; bin?: string[]; approve?: Approver; policy?: () => PermissionPolicy };
type Model = { value: string; displayName: string; description?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] };
/** 控制请求的回话：initialize 给型号表，get_usage 给额度。 */
type Answer = { models?: Model[]; rate_limits?: ClaudeUsage | null };
type Wire = { type: string; subtype?: string; isReplay?: boolean; session_id?: string; request_id?: string; is_error?: boolean; error?: string; result?: string; errors?: string[];
  response?: { subtype: string; request_id: string; response?: Answer };
  request?: { subtype: string; server_name?: string; tool_name?: string; input?: Record<string, unknown>;
    message?: { id?: string | number; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } } };
  event?: { type: string; delta?: { type: string; text?: string }; message?: { usage?: WireUsage } }; rate_limit_info?: ClaudeRateLimit;
  usage?: WireUsage; message?: { content: string | { type: string; text?: string }[] } };
type WireUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
/** 回 control_request 只要这几样；列模型、读额度的临时进程也是它。 */
type Wired = { proc: Proc; tools: YuanTool[]; turn?: Turn };
/** sessionId：进程里现在这段对话，空是还没说过话的新会话；stable：起进程时系统提示里不变段的指纹；listed：进程拉到的那份工具清单。ready：初始化回了没，进程先退就是 false。 */
type Session = Wired & { model: string; effort?: string; stable: string; listed: string; sessionId: string; initialized: boolean; ready: Promise<boolean>; stop(): Promise<void> };
type Turn = { input: BrainTurnInput; resolve: (r: BrainTurnResult) => void; controller: AbortController; row?: SessionRow;
  message: ReturnType<typeof turnMessage>; session?: Session; sessionId: string; seen: string | null; injected: number;
  text: string; lastText: string; open: boolean; unconsumed: number; sent: boolean; aborted: boolean; ended: boolean; restarted: boolean; compacted: boolean;
  steers: { id: string; text: string; images?: BrainImage[] }[]; failure?: BrainFailure; usage: ReturnType<typeof zeroUsage>; quota: QuotaReading[];
  requests: number; peakInput: number; timer?: NodeJS.Timeout };
// 带图就换成内容块数组，图在前字在后（官方视觉文档的建议）；没图照旧是纯字符串。CLI 把历史当文字喂，只有这一轮和插话带图。
// 没有工具在跑时排队的几句会被 CLI 并成一条，带 uuid 才逐条回显；/help 这类内置命令它自己处理、从不回显，垫个换行就当普通话。
const user = (said: string, images: BrainImage[] = []) => {
  const text = said.startsWith('/') ? `\n${said}` : said;
  return { type: 'user', uuid: randomUUID(), message: { role: 'user',
    content: images.length ? [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: imageData(i) } })), { type: 'text', text }] : text },
  parent_tool_use_id: null, session_id: '' };
};
const control = (subtype: string) => ({ type: 'control_request', request_id: randomUUID(), request: { subtype, ...(subtype === 'initialize' && { sdkMcpServers: ['yuan'] }),
  // 不跳过的话它会把近七天的会话记录全读一遍。
  ...(subtype === 'get_usage' && { skip_behaviors: true }) } });
const failureOf = (text: string): BrainFailure | undefined => /rate limit|usage limit/i.test(text) ? 'rate_limit'
  : /not logged in|invalid api key|\/login|\b401\b/i.test(text) ? 'auth' : undefined;

export class ClaudeCodeBrain implements BrainProvider {
  readonly id = 'claude' as const;
  private readonly options: CliBrainOptions;
  private readonly bin: string[];
  private readonly command: string;
  private readonly store: SessionStore;
  private readonly live = new LiveSessions<Session>();
  private readonly active = new Map<Via, Turn>();
  private readonly models = new ClaudeModels(() => this.loadModels());
  /** detect 顺手记下的账号，about 直接给，不再起一次进程。 */
  private account?: NonNullable<BrainAbout['account']>;
  constructor(options: CliBrainOptions) {
    this.options = options; this.bin = options.bin ?? ['claude'];
    const command = this.bin[0]; if (!command) throw new Error('CLI 可执行文件不能为空');
    this.command = command; this.store = new SessionStore(options.db, this.id);
    for (const { channel, pid } of this.store.pids()) { reapStale(pid, basename(this.command)); this.store.setPid(channel, null); }
  }
  private env(): NodeJS.ProcessEnv { return cliEnv(this.options.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }); }
  private cwd(channel: string): string { const cwd = join(this.options.dataDir, 'brain', this.id, channel); mkdirSync(cwd, { recursive: true }); return cwd; }
  private args(model?: string, effort?: string, resume?: string, stable = '', tools: YuanTool[] = []): string[] {
    return [...this.bin.slice(1), '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
      '--permission-prompt-tool', 'stdio', '--setting-sources', '', '--tools', 'ToolSearch', '--strict-mcp-config', '--mcp-config',
      JSON.stringify({ mcpServers: { yuan: { type: 'sdk', name: 'yuan' } } }), '--allowedTools', 'mcp__yuan__*,ToolSearch',
      '--system-prompt', claudeSystem(stable, tools), '--exclude-dynamic-system-prompt-sections', '--disable-slash-commands',
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(resume ? ['--resume', resume] : [])];
  }
  private note(type: string, error: unknown, fields: Record<string, unknown> = {}): void { noteFailure(this.options.dataDir, type, error, { brain: this.id, ...fields }); }
  async detect(): Promise<Availability> {
    const r = await runOnce(this.command, [...this.bin.slice(1), 'auth', 'status', '--json'], this.env());
    if (r.spawnError === 'ENOENT') return { ok: false, reason: '未安装', command: INSTALL_CLAUDE, missing: true };
    let status: { loggedIn?: boolean; email?: string; subscriptionType?: string } = {};
    try { status = JSON.parse(r.stdout) as typeof status; } catch { /* 非 JSON 输出没有可用登录确认。 */ }
    const plan = status.subscriptionType && status.subscriptionType[0]?.toUpperCase() + status.subscriptionType.slice(1);
    this.account = status.loggedIn === true ? { ...(status.email && { name: status.email }), ...(plan && { plan }) } : undefined;
    return status.loggedIn === true ? { ok: true } : { ok: false, reason: '未登录', command: 'claude' };
  }
  async about(): Promise<BrainAbout> {
    const version = await cliVersion(this.command, this.bin.slice(1), this.env());
    return { ...(version && { version }), ...(this.account && { account: this.account }) };
  }
  health(): Promise<Availability> { return this.detect(); }
  // 系统提示走文件：整理记忆的规格很长，放命令行参数会撞参数长度上限。
  async once(o: BrainOnce): Promise<{ text: string; usage: Usage } | null> {
    const cwd = this.cwd('background'); const sys = join(cwd, `${randomUUID()}.md`);
    writeFileSync(sys, o.system);
    const r = await runOnce(this.command, [...this.bin.slice(1), '-p', '--output-format', 'json', '--tools', '', '--setting-sources', '',
      '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--system-prompt-file', sys,
      ...(o.model ? ['--model', o.model] : []), ...(o.effort ? ['--effort', o.effort] : [])], this.env(), o.timeoutMs,
    { input: o.prompt, cwd, ...(o.signal && { signal: o.signal }) }).finally(() => rmSync(sys, { force: true }));
    let m: Wire;
    try { m = JSON.parse(r.stdout) as Wire; } catch (e) {
      if (!o.signal?.aborted) this.note('brain_once_failed', r.spawnError || r.stderr.trim() ? new Error(`${r.spawnError ?? ''} ${r.stderr.trim().slice(0, 200)}`.trim()) : r.code === null ? new Error('超时被掐') : e, { code: r.code });
      return null;
    }
    if (m.type !== 'result' || m.subtype !== 'success' || m.is_error || typeof m.result !== 'string' || providerFailure(m.result)) {
      if (!o.signal?.aborted) this.note('brain_once_failed', new Error(`${m.subtype ?? m.type}：${String(m.result ?? '').slice(0, 200)}`));
      return null;
    }
    const u = m.usage ?? {};
    const usage = { ...zeroUsage(), input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
    return { text: m.result, usage: { ...usage, totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite } };
  }
  listModels(): Promise<BrainModel[]> { return this.models.list(); }
  refreshModels(): Promise<BrainModel[]> { return this.models.refresh(); }
  clearCache(): void { this.models.clear(); }
  private async loadModels(): Promise<BrainModel[]> {
    return ((await this.ask('initialize', '_models', 'brain_models_failed'))?.models ?? [])
      .filter(v => typeof v?.value === 'string' && v.value.trim() && typeof v.displayName === 'string')
      .map((v) => ({ id: v.value, label: claudeLabel(v.value, v.displayName, v.description), efforts: v.supportsEffort ? v.supportedEffortLevels ?? [] : [] }));
  }
  /** 现问一次额度，不调模型。没登录、起不来都当没读到。 */
  async readQuota(): Promise<QuotaReading[]> { return claudeUsageQuota((await this.ask('get_usage', '_quota', 'brain_quota_failed'))?.rate_limits); }
  /** 起个临时进程握手、问一句就关；15 秒没回、进程先退都是 undefined。 */
  private async ask(subtype: 'initialize' | 'get_usage', dir: string, failed: string): Promise<Answer | undefined> {
    let resolve!: (a?: Answer) => void;
    const result = new Promise<Answer | undefined>((r) => { resolve = r; });
    const asked = control(subtype);
    const session: Wired = { tools: [],
      proc: startProc({ command: this.command, args: this.args(), cwd: this.cwd(dir), env: this.env(), onMessage: (raw) => {
      const m = raw as Wire;
      if (m.type === 'control_request') { void this.respond(session, m).catch((e: unknown) => { this.note(failed, e); resolve(); }); return; }
      if (m.type === 'control_response' && m.response?.request_id === asked.request_id) resolve(m.response.subtype === 'success' ? m.response.response : undefined);
    } }) };
    const proc = session.proc;
    const timer = setTimeout(() => resolve(), 15_000);
    void proc.exited.then(() => resolve());
    if (subtype !== 'initialize') proc.send(control('initialize'));
    proc.send(asked);
    try { return await result; } finally { clearTimeout(timer); await proc.stop(); }
  }
  startTurn(input: BrainTurnInput): BrainTurn {
    if (this.active.has(input.channel)) throw new Error('这个渠道已有一轮在跑');
    this.live.busy(input.channel);
    let resolve!: Turn['resolve'];
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const row = this.store.get(input.channel); const message = turnMessage(input, row);
    const t: Turn = { input, resolve, row, message, controller: new AbortController(), sessionId: message.fresh ? '' : (row?.session_id ?? ''),
      seen: message.seen, injected: (message.fresh ? 0 : (row?.injected ?? 0)) + message.text.length, text: '', lastText: '', open: false,
      unconsumed: 0, sent: false, aborted: false, ended: false, restarted: false, compacted: false, steers: [], usage: zeroUsage(), quota: [], requests: 0, peakInput: 0 };
    this.active.set(input.channel, t);
    void this.begin(t).catch((e: unknown) => { this.note('brain_turn_failed', e); this.finish(t, 'error', 'other'); });
    return { done, abort: () => this.abort(t), steer: (id, text, _at, images) => {
      if (t.ended || t.aborted || !t.sent || !t.session || t.session.turn !== t) return;
      t.steers.push({ id, text, ...(images && { images }) }); t.unconsumed++; t.session.proc.send(user(text, images)); t.seen = id; t.injected += text.length;
      input.onEvent({ type: 'message_end', steerId: id });
    } };
  }
  /** 起一个渠道的进程并发初始化；预热和正常一轮都走这里。 */
  private spawn(channel: Via, o: { model: string; effort?: string; resume: string; stable: string; tools: YuanTool[] }): Session {
    const init = control('initialize');
    let ready!: (ok: boolean) => void;
    const session: Session = { model: o.model, effort: o.effort, stable: stableHash(o.stable), listed: toolNames(o.tools), sessionId: o.resume, tools: o.tools, initialized: false,
      ready: new Promise((r) => { ready = r; }),
      proc: startProc({ command: this.command, args: this.args(o.model, o.effort, o.resume, o.stable, o.tools), cwd: this.cwd(channel),
        env: this.env(), onMessage: (raw) => {
          const m = raw as Wire;
          if (m.type === 'control_response' && m.response?.request_id === init.request_id) ready(true);
          void this.receive(session, m).catch((e: unknown) => {
            this.note('brain_turn_failed', e);
            this.live.forget(channel); session.proc.kill();
            if (session.turn) this.finish(session.turn, 'error', 'other');
          }); } }), stop() { return this.proc.stop(); } };
    this.live.set(channel, session);
    void session.proc.exited.then(() => {
      ready(false);
      if (this.live.get(channel) !== session) return;
      this.live.forget(channel); this.store.setPid(channel, null);
      const current = session.turn;
      if (!current) return;
      const error = session.proc.stderrTail();
      if (this.resumeMissing(current, error)) return;
      this.finish(current, current.aborted ? 'aborted' : 'error', current.failure ?? failureOf(error) ?? (session.initialized ? 'other' : 'spawn'));
    });
    session.proc.send(init);
    return session;
  }
  /** 起好最近那个渠道的进程等主人开口：不变段和账上记的一样就接着原会话，否则起空的。 */
  async warm(w: BrainWarm): Promise<void> {
    if (this.active.has(w.channel) || this.live.get(w.channel)) return;
    const row = this.store.get(w.channel);
    const resume = row && !rotate(row, stableHash(w.stable)) ? row.session_id : '';
    const s = this.spawn(w.channel, { model: w.model, ...(w.effort !== undefined && { effort: w.effort }), resume, stable: w.stable, tools: w.tools });
    if (!await s.ready) throw new Error(s.proc.stderrTail() || '进程没等初始化回来就退了');
    if (this.live.get(w.channel) !== s) return;
    this.store.setPid(w.channel, s.proc.pid);
    if (!this.active.has(w.channel)) this.live.idle(w.channel, () => this.store.setPid(w.channel, null));
  }
  private async begin(t: Turn): Promise<void> {
    const { input } = t; let s = this.live.get(input.channel); t.session = s;
    // 只有正好是这段对话、同一份不变段和工具清单、同一个模型档位的进程能接着用；预热起的空会话正好接新会话。
    if (s && (s.sessionId !== t.sessionId || s.stable !== t.message.stable || s.listed !== toolNames(input.tools) || s.model !== input.model || s.effort !== input.effort)) {
      this.live.forget(input.channel); await s.stop(); s = undefined;
    }
    if (t.ended) return;
    if (t.aborted) { this.finish(t, 'aborted'); return; }
    s ??= this.spawn(input.channel, { model: input.model, ...(input.effort !== undefined && { effort: input.effort }), resume: t.sessionId,
      stable: input.prompt.stable, tools: input.tools });
    s.tools = input.tools; s.turn = t; t.session = s; t.unconsumed = 1 + t.steers.length; t.sent = true;
    this.save(t); s.proc.send(user(t.message.text, t.input.pending.flatMap((m) => m.images ?? [])));
    for (const steer of t.steers) s.proc.send(user(steer.text, steer.images));
  }
  private save(t: Turn): void {
    this.store.save(t.input.channel, { session_id: t.sessionId, seen_id: t.seen, seen_turn: t.row?.seen_turn ?? null, injected: t.injected,
      pid: t.session && this.live.get(t.input.channel) === t.session && t.session.proc.pid > 1 ? t.session.proc.pid : null, stable: t.message.stable,
      ...viewColumns(t.message, t.row, t.sent, t.peakInput, t.compacted) });
  }
  private resumeMissing(t: Turn, error: string): boolean {
    if (!t.sessionId || t.message.fresh || t.restarted || t.aborted || !/No conversation found/i.test(error)) return false;
    t.restarted = true; t.sent = false;
    const old = this.live.forget(t.input.channel) ?? t.session;
    if (old) old.turn = undefined;
    this.store.drop(t.input.channel); t.row = undefined; t.message = turnMessage(t.input, undefined);
    t.sessionId = ''; t.seen = t.steers.at(-1)?.id ?? t.message.seen;
    t.injected = t.message.text.length + t.steers.reduce((n, steer) => n + steer.text.length, 0);
    void (async () => { await old?.stop(); await this.begin(t); })().catch((e: unknown) => { this.note('brain_turn_failed', e); this.finish(t, 'error', 'other'); }); return true;
  }
  private async receive(s: Session, m: Wire): Promise<void> {
    if (m.type === 'control_request') { await this.respond(s, m); return; }
    const t = s.turn;
    if (!t || t.ended) return;
    if (m.type === 'system' && m.subtype === 'init') { s.initialized = true; s.sessionId = t.sessionId = m.session_id ?? t.sessionId; this.save(t); }
    // CLI 自己压缩了会话：这一轮照常跑完，结账时记下，下一轮换新会话。
    else if (m.type === 'system' && m.subtype === 'compact_boundary') t.compacted = true;
    // --replay-user-messages：CLI 真正吃进一条我们发的话时回显它，带 isReplay；工具结果和它压缩后自己插的续写提示也是 user 消息，都不带。
    else if (m.type === 'user' && m.isReplay) t.unconsumed--;
    else if (m.type === 'rate_limit_event' && m.rate_limit_info) {
      t.quota.push(...claudeQuota(m.rate_limit_info));
      if (m.rate_limit_info.status === 'rejected') t.failure = 'rate_limit';
    }
    else if (m.type === 'assistant' && m.error) {
      const content = m.message?.content;
      const text = typeof content === 'string' ? content : (content ?? []).flatMap((c) => c.text ? [c.text] : []).join('');
      t.failure ??= m.error === 'rate_limit' ? 'rate_limit' : providerFailure(text) ?? failureOf(text) ?? 'other';
    }
    else if (m.type === 'stream_event' && m.event) {
      const event = m.event;
      if (event.type === 'message_start') {
        // 每次模型请求恰好一个 message_start，带着这次请求的输入用量；result 里的是整轮合计。
        const u = event.message?.usage;
        if (u) { t.requests++; t.peakInput = Math.max(t.peakInput, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)); }
        this.endMessage(t); t.open = true; t.lastText = ''; t.input.onEvent({ type: 'message_start', role: 'assistant' });
      }
      else if (event.type === 'message_stop') this.endMessage(t);
      else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const delta = event.delta.text ?? ''; t.text += delta; t.lastText += delta; t.input.onEvent({ type: 'text', delta });
      } else t.input.onEvent({ type: 'activity' });
    } else if (m.type === 'result') {
      // CLI 有时把额度提示包在 success 里；只识别供应商整句格式，不按正文里的关键词误判。
      t.failure ??= providerFailure(m.result ?? '') ?? providerFailure(t.lastText);
      if (m.is_error || m.subtype !== 'success') {
        const error = [m.result, ...(m.errors ?? []), s.proc.stderrTail()].join('\n');
        if (this.resumeMissing(t, error)) return;
        t.failure ??= failureOf(error) ?? 'other';
      }
      s.sessionId = t.sessionId = m.session_id ?? t.sessionId;
      const u = m.usage;
      if (u) { t.usage.input += u.input_tokens ?? 0; t.usage.output += u.output_tokens ?? 0;
        t.usage.cacheRead += u.cache_read_input_tokens ?? 0; t.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
        t.usage.totalTokens = t.usage.input + t.usage.output + t.usage.cacheRead + t.usage.cacheWrite; }
      // 工具执行中到的插话会被并进当前这轮、只出一个 result；还有没吃进的话，CLI 会另起一轮，接着等。
      if (t.failure || t.unconsumed === 0) this.finish(t, t.aborted ? 'aborted' : t.failure ? 'error' : 'finished', t.failure);
    }
  }
  private async respond(s: Wired, m: Wire): Promise<void> {
    const r = m.request; if (!r) return;
    const t = s.turn; let response: unknown = {};
    if (r.subtype === 'can_use_tool') {
      const policy = this.options.policy?.() ?? getPermissionPolicy({ db: this.options.db });
      const verdict = evaluateToolCall({ name: r.tool_name ?? '', rawInput: r.input ?? {}, home: this.options.env.HOME }, policy);
      if (verdict.effect === 'allow') {
        response = { behavior: 'allow', updatedInput: r.input };
      } else if (verdict.effect === 'deny') {
        response = { behavior: 'deny', message: `权限策略禁止：${verdict.reason}` };
      } else {
        const cmd = extractCommand(r.input);
        const decision = t && !t.aborted ? await this.options.approve?.({ brain: this.id, channel: t.input.channel, turnId: t.input.turnId,
          tool: r.tool_name ?? '', detail: cmd ?? JSON.stringify(r.input ?? {}) }, t.controller.signal) : undefined;
        response = decision?.allow ? { behavior: 'allow', updatedInput: r.input } : { behavior: 'deny', message: decision?.reason ?? '元没批' };
      }
    } else if (r.subtype === 'mcp_message' && r.server_name === 'yuan' && r.message) {
      const msg = r.message; let result: unknown = {}; let error: unknown;
      if (msg.id === undefined) result = {};
      else if (msg.method === 'initialize') result = { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'yuan', version: '1' } };
      else if (msg.method === 'tools/list') result = { tools: toolSpecs(s.tools) };
      else if (msg.method === 'tools/call') {
        const outcome: ToolOutcome = t && !t.aborted ? await runTool(t.input, String(msg.id), (msg.params?.name ?? '').replace(/^mcp__yuan__/, ''), msg.params?.arguments, t.controller.signal)
          : { text: '元没批', isError: true };
        result = { content: [{ type: 'text', text: outcome.text }, ...(outcome.images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }))], isError: outcome.isError };
      } else error = { code: -32601, message: '未知方法' };
      response = { mcp_response: { jsonrpc: '2.0', id: msg.id ?? 0, ...(error ? { error } : { result }) } };
    }
    s.proc.send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  }
  private endMessage(t: Turn): void { if (t.open) { t.open = false; t.input.onEvent({ type: 'message_end' }); } }
  private finish(t: Turn, status: BrainTurnResult['status'], failure?: BrainFailure): void {
    if (t.ended) return;
    t.ended = true; clearTimeout(t.timer); t.controller.abort(); this.endMessage(t);
    this.save(t);
    const row = this.store.get(t.input.channel);
    if (status === 'finished' && row) this.store.save(t.input.channel, { ...row, seen_turn: t.input.turnId });
    if (t.session) t.session.turn = undefined;
    if (status === 'error') {
      const old = this.live.forget(t.input.channel); old?.proc.kill(); this.store.setPid(t.input.channel, null);
    }
    this.active.delete(t.input.channel); this.live.idle(t.input.channel, () => this.store.setPid(t.input.channel, null));
    t.resolve({ status, text: t.text, lastText: t.lastText, usage: t.usage, quota: t.quota, stopReason: status === 'finished' ? 'stop' : status,
      ...(t.requests > 0 && { requests: t.requests, peakInput: t.peakInput }),
      errorStatus: null, retry: status === 'error' && failure === 'other', ...(status === 'error' && { failure: failure ?? 'other' }) });
  }
  private abort(t: Turn): void {
    if (t.ended || t.aborted) return;
    t.aborted = true; t.controller.abort();
    t.session?.proc.send(control('interrupt'));
    t.timer = setTimeout(() => {
      const s = this.live.forget(t.input.channel) ?? t.session; s?.proc.kill(); this.finish(t, 'aborted');
    }, STOP_GRACE_MS);
  }
  async close(): Promise<void> {
    const channels = this.live.channels();
    for (const t of this.active.values()) this.abort(t);
    await this.live.closeAll();
    for (const t of this.active.values()) this.finish(t, 'aborted');
    for (const channel of channels) this.store.setPid(channel, null);
  }
}
