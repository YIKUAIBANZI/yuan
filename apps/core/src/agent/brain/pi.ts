// 主人装的 pi 当前台大脑：`pi --mode rpc`，一渠道一个常驻进程。工具只有元的，经 pi-tools.ts 扩展转到本机工具端点。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type { Api, Model, Usage } from '@earendil-works/pi-ai';
import type { Via } from '@yuan/shared';
import { noteFailure } from './failure.ts';
import type { CliBrainOptions } from './claude.ts';
import { cliSystem, imageData, LiveSessions, rotate, runTool, SessionStore, stableHash, toolNames, turnMessage, viewColumns } from './cli.ts';
import type { SessionRow } from './cli.ts';
import { cliEnv, cliVersion, reapStale, startProc, STOP_GRACE_MS } from './proc.ts';
import type { Proc } from './proc.ts';
import { ToolPort } from './tool-port.ts';
import { zeroUsage } from './types.ts';
import type { BrainImage } from '../attachments.ts';
import type { YuanTool } from '../types.ts';
import type { Availability, BrainAbout, BrainFailure, BrainModel, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult, BrainWarm } from './types.ts';

const EXTENSION = fileURLToPath(new URL('./pi-tools.ts', import.meta.url));
const INSTALL = 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent';
// 主人全局的扩展、技能、模板、主题、AGENTS.md 和项目信任一概不带；只认命令行给的。
const ISOLATE = ['--mode', 'rpc', '-ns', '-np', '-nc', '--no-themes', '-na'];

type Wire = { type: string; id?: string; command?: string; success?: boolean; error?: string; aborted?: boolean; finalError?: string;
  data?: { models?: Model<Api>[]; sessionId?: string; messageCount?: number };
  message?: { role?: string; stopReason?: string; errorMessage?: string; usage?: Usage };
  assistantMessageEvent?: { type: string; delta?: string } };
/** sessionId：pi 里这段会话的 id，起进程时就定了；resumed：按旧 id 起的；empty：会话里还一条消息都没有（新会话，或按 id 没找到旧的）。 */
type Session = { proc: Proc; model: string; effort?: string; stable: string; listed: string; sessionId: string; resumed: boolean; tools: YuanTool[]; empty: boolean;
  initialized: boolean; ready: Promise<boolean>; calls: Map<string, (m: Wire) => void>; turn?: Turn; stop(): Promise<void> };
type Turn = { input: BrainTurnInput; resolve: (r: BrainTurnResult) => void; controller: AbortController; row?: SessionRow;
  message: ReturnType<typeof turnMessage>; session?: Session; sessionId: string; seen: string | null; injected: number;
  text: string; lastText: string; open: boolean; sent: boolean; aborted: boolean; ended: boolean; failure?: BrainFailure;
  usage: Usage; requests: number; peakInput: number; timer?: NodeJS.Timeout };

const image = (i: BrainImage) => ({ type: 'image', data: imageData(i), mimeType: i.mime });
const classify = (text = ''): BrainFailure | undefined => /rate.?limit|usage limit|quota|too many requests|\b429\b/i.test(text) ? 'rate_limit'
  : /no api key|no model selected|no models available|not logged in|unauthorized|authentication|invalid api key|\/login|\b401\b/i.test(text) ? 'auth' : undefined;

export class PiBrain implements BrainProvider {
  readonly id = 'pi' as const;
  private readonly options: CliBrainOptions;
  private readonly bin: string[];
  private readonly command: string;
  private readonly store: SessionStore;
  private readonly live = new LiveSessions<Session>();
  private readonly active = new Map<Via, Turn>();
  private readonly port: ToolPort;
  private models?: Promise<BrainModel[]>;
  constructor(options: CliBrainOptions) {
    this.options = options; this.bin = options.bin ?? ['pi'];
    const command = this.bin[0]; if (!command) throw new Error('CLI 可执行文件不能为空');
    this.command = command; this.store = new SessionStore(options.db, this.id);
    for (const { channel, pid } of this.store.pids()) { reapStale(pid, basename(this.command)); this.store.setPid(channel, null); }
    // 端点路径里的渠道名是起进程时自己填的。
    this.port = new ToolPort({
      failed: (error) => this.note('brain_tool_port_failed', error),
      tools: (channel) => this.live.get(channel as Via)?.tools ?? [],
      call: (channel, name, args) => {
        const t = this.active.get(channel as Via);
        return t?.sent && !t.aborted ? runTool(t.input, randomUUID(), name, args, t.controller.signal) : Promise.resolve({ text: '元没批', isError: true });
      },
    });
  }
  private note(type: string, error: unknown): void { noteFailure(this.options.dataDir, type, error, { brain: this.id }); }
  private cwd(channel: string): string { const cwd = join(this.options.dataDir, 'brain', this.id, channel); mkdirSync(cwd, { recursive: true }); return cwd; }

  /** 只问 pi 配了哪些模型：不带会话、不联网刷模型目录、不加载任何工具。 */
  private probe(): Promise<{ models?: Model<Api>[]; spawnError?: string }> {
    let resolve!: (r: { models?: Model<Api>[]; spawnError?: string }) => void;
    const result = new Promise<{ models?: Model<Api>[]; spawnError?: string }>((r) => { resolve = r; });
    const proc = startProc({ command: this.command, args: [...this.bin.slice(1), ...ISOLATE, '--offline', '--no-session', '-ne', '-nt'],
      cwd: this.cwd('_models'), env: cliEnv(this.options.env, { PI_SKIP_VERSION_CHECK: '1' }), onMessage: (raw) => {
        const m = raw as Wire;
        if (m.type === 'response' && m.id === 'models') resolve({ models: m.data?.models ?? [] });
      } });
    const timer = setTimeout(() => resolve({}), 15_000);
    void proc.exited.then((e) => resolve(e.spawnError ? { spawnError: e.spawnError } : {}));
    proc.send({ type: 'get_available_models', id: 'models' });
    return result.finally(() => { clearTimeout(timer); void proc.stop(); });
  }
  async detect(): Promise<Availability> {
    const r = await this.probe();
    if (r.spawnError === 'ENOENT') return { ok: false, reason: '未安装', command: INSTALL, missing: true };
    if (!r.models) return { ok: false, reason: '起不来', command: 'pi' };
    return r.models.length ? { ok: true } : { ok: false, reason: '未配置模型', command: 'pi' };
  }
  health(): Promise<Availability> { return this.detect(); }
  async about(): Promise<BrainAbout> {
    const version = await cliVersion(this.command, this.bin.slice(1), cliEnv(this.options.env, { PI_SKIP_VERSION_CHECK: '1' }));
    return version ? { version } : {};
  }
  // 列不出来多半是还没配好：不缓存，下次再问。
  listModels(): Promise<BrainModel[]> {
    return this.models ??= this.probe().then((r) => {
      const models = (r.models ?? []).map((m) => ({ id: `${m.provider}/${m.id}`, label: m.name, efforts: m.reasoning ? getSupportedThinkingLevels(m) : [] }));
      if (!models.length) this.models = undefined;
      return models;
    }, (e: unknown) => { this.note('brain_models_failed', e); throw e; });
  }

  startTurn(input: BrainTurnInput): BrainTurn {
    if (this.active.has(input.channel)) throw new Error('这个渠道已有一轮在跑');
    this.live.busy(input.channel);
    let resolve!: Turn['resolve'];
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const row = this.store.get(input.channel); const message = turnMessage(input, row);
    const t: Turn = { input, resolve, row, message, controller: new AbortController(), sessionId: message.fresh ? '' : (row?.session_id ?? ''),
      seen: message.seen, injected: (message.fresh ? 0 : (row?.injected ?? 0)) + message.text.length, text: '', lastText: '', open: false,
      sent: false, aborted: false, ended: false, usage: zeroUsage(), requests: 0, peakInput: 0 };
    this.active.set(input.channel, t);
    void this.begin(t).catch((e: unknown) => { this.note('brain_turn_failed', e); this.finish(t, 'error', 'other'); });
    return { done, abort: () => this.abort(t), steer: (id, text, _at, images) => {
      const s = t.session;
      if (t.ended || t.aborted || !t.sent || !s || s.turn !== t) return;
      // pi 回包说收下了才算插进去；它在这一步的工具跑完、下一次问模型之前送进去。
      this.request(s, { type: 'steer', message: text, ...(images?.length && { images: images.map(image) }) }, (r) => {
        if (!r.success || t.ended) return;
        t.seen = id; t.injected += text.length; this.save(t);
        input.onEvent({ type: 'message_end', steerId: id });
      });
    } };
  }
  private request(s: Session, command: Record<string, unknown>, onResponse: (m: Wire) => void): void {
    const id = randomUUID(); s.calls.set(id, onResponse); s.proc.send({ ...command, id });
  }
  /** 起一个渠道的进程；resume 为空就开新会话。会话文件放在元的数据目录里，不进 ~/.pi。 */
  private spawn(channel: Via, url: string, o: { model: string; effort?: string; resume: string; stable: string; tools: YuanTool[] }): Session {
    const cwd = this.cwd(channel); const sessionId = o.resume || randomUUID();
    let ready!: (ok: boolean) => void;
    const session: Session = { model: o.model, effort: o.effort, stable: stableHash(o.stable), listed: toolNames(o.tools), sessionId, resumed: !!o.resume, tools: o.tools, empty: true,
      initialized: false, ready: new Promise((r) => { ready = r; }), calls: new Map(),
      proc: startProc({ command: this.command, cwd, env: cliEnv(this.options.env, { YUAN_TOOLS_URL: url, YUAN_TOOLS_TOKEN: this.port.token, PI_SKIP_VERSION_CHECK: '1' }),
        args: [...this.bin.slice(1), ...ISOLATE, '-ne', '-e', EXTENSION, '-nbt', '--session-dir', join(cwd, 'sessions'), '--session-id', sessionId,
          '--system-prompt', cliSystem(o.stable), '--model', o.model, ...(o.effort ? ['--thinking', o.effort] : [])],
        onMessage: (raw) => this.receive(session, raw as Wire) }),
      stop() { return this.proc.stop(); } };
    this.live.set(channel, session);
    void session.proc.exited.then(() => {
      ready(false);
      if (this.live.get(channel) !== session) return;
      this.live.forget(channel); this.store.setPid(channel, null);
      const t = session.turn;
      if (t) this.finish(t, t.aborted ? 'aborted' : 'error', t.failure ?? classify(session.proc.stderrTail()) ?? (session.initialized ? 'other' : 'spawn'));
    });
    // get_state 回来才算握手成功，顺带知道按 id 打开的会话里有没有东西。
    this.request(session, { type: 'get_state' }, (m) => {
      session.initialized = true; session.empty = !m.data?.messageCount; ready(true);
    });
    return session;
  }
  /** 起好最近那个渠道的进程等主人开口：不变段和账上记的一样就接着原会话，否则起空的。 */
  async warm(w: BrainWarm): Promise<void> {
    if (this.active.has(w.channel) || this.live.get(w.channel)) return;
    const url = await this.port.url(w.channel);
    if (this.active.has(w.channel) || this.live.get(w.channel)) return;
    const row = this.store.get(w.channel);
    const resume = row && !rotate(row, stableHash(w.stable)) ? row.session_id : '';
    const s = this.spawn(w.channel, url, { model: w.model, ...(w.effort !== undefined && { effort: w.effort }), resume, stable: w.stable, tools: w.tools });
    if (!await s.ready) throw new Error(s.proc.stderrTail() || '进程没等 get_state 回来就退了');
    if (this.live.get(w.channel) !== s) return;
    this.store.setPid(w.channel, s.proc.pid);
    if (!this.active.has(w.channel)) this.live.idle(w.channel, () => this.store.setPid(w.channel, null));
  }
  private async begin(t: Turn): Promise<void> {
    const { input } = t;
    const url = await this.port.url(input.channel);
    let s = this.live.get(input.channel);
    // 同一份不变段和工具清单、同一个模型档位，并且正好是这段会话（新会话就要还没说过话的进程）才接着用。
    if (s && (s.stable !== t.message.stable || s.listed !== toolNames(input.tools) || s.model !== input.model || s.effort !== input.effort || (t.sessionId ? s.sessionId !== t.sessionId : s.resumed || !s.empty))) {
      this.live.forget(input.channel); await s.stop(); s = undefined;
    }
    if (t.ended) return;
    if (t.aborted) { this.finish(t, 'aborted'); return; }
    s ??= this.spawn(input.channel, url, { model: input.model, ...(input.effort !== undefined && { effort: input.effort }), resume: t.sessionId,
      stable: input.prompt.stable, tools: input.tools });
    s.tools = input.tools; s.turn = t; t.session = s;
    // 进程先退了由退出那边结账。
    if (!await s.ready || t.ended) return;
    if (t.aborted) { this.finish(t, 'aborted'); return; }
    if (!t.message.fresh && s.empty) {
      // 按 id 没找到会话文件，pi 新建了个空的：账作废，整段历史重喂。
      this.store.drop(input.channel); t.row = undefined; t.message = turnMessage(input, undefined);
      t.seen = t.message.seen; t.injected = t.message.text.length;
    }
    t.sessionId = s.sessionId; s.empty = false; t.sent = true; this.save(t);
    const images = input.pending.flatMap((m) => m.images ?? []);
    this.request(s, { type: 'prompt', message: t.message.text, ...(images.length && { images: images.map(image) }) }, (r) => {
      if (!r.success) this.finish(t, 'error', classify(r.error) ?? 'other');
    });
  }
  private save(t: Turn): void {
    this.store.save(t.input.channel, { session_id: t.sessionId, seen_id: t.seen, seen_turn: t.row?.seen_turn ?? null, injected: t.injected,
      pid: t.session && this.live.get(t.input.channel) === t.session && t.session.proc.pid > 1 ? t.session.proc.pid : null, stable: t.message.stable,
      ...viewColumns(t.message, t.row, t.sent, t.peakInput) });
  }
  private receive(s: Session, m: Wire): void {
    if (m.type === 'response') {
      const reply = m.id === undefined ? undefined : s.calls.get(m.id);
      if (m.id !== undefined) s.calls.delete(m.id);
      reply?.(m); return;
    }
    const t = s.turn;
    if (!t || t.ended || !t.sent) return;
    if (m.type === 'message_start' && m.message?.role === 'assistant') {
      this.endMessage(t); t.open = true; t.lastText = ''; t.input.onEvent({ type: 'message_start', role: 'assistant' });
    } else if (m.type === 'message_update') {
      const e = m.assistantMessageEvent;
      if (e?.type === 'text_delta') { const delta = e.delta ?? ''; t.text += delta; t.lastText += delta; t.input.onEvent({ type: 'text', delta }); }
      else t.input.onEvent({ type: 'activity' });
    } else if (m.type === 'message_end' && m.message?.role === 'assistant') {
      // 每条助手消息就是一次模型请求，带着这次的用量。
      const u = m.message.usage;
      if (u) {
        t.requests++; t.peakInput = Math.max(t.peakInput, u.input + u.cacheRead + u.cacheWrite);
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) t.usage[k] += u[k];
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) t.usage.cost[k] += u.cost[k];
      }
      if (m.message.stopReason === 'error') t.failure = classify(m.message.errorMessage) ?? 'other';
      this.endMessage(t);
    } else if (m.type === 'auto_retry_start') { t.failure = undefined; t.input.onEvent({ type: 'activity' }); }
    else if (m.type === 'auto_retry_end' && !m.success) t.failure = classify(m.finalError) ?? 'other';
    else if (m.type === 'agent_settled') this.finish(t, t.aborted || m.aborted ? 'aborted' : t.failure ? 'error' : 'finished', t.failure);
  }
  private endMessage(t: Turn): void { if (t.open) { t.open = false; t.input.onEvent({ type: 'message_end' }); } }
  private finish(t: Turn, status: BrainTurnResult['status'], failure?: BrainFailure): void {
    if (t.ended) return;
    t.ended = true; clearTimeout(t.timer); t.controller.abort(); this.endMessage(t);
    if (t.sent) this.save(t);
    const row = this.store.get(t.input.channel);
    if (status === 'finished' && row) this.store.save(t.input.channel, { ...row, seen_turn: t.input.turnId });
    if (t.session?.turn === t) t.session.turn = undefined;
    this.active.delete(t.input.channel); this.live.idle(t.input.channel, () => this.store.setPid(t.input.channel, null));
    t.resolve({ status, text: t.text, lastText: t.lastText, usage: t.usage, stopReason: status === 'finished' ? 'stop' : status,
      ...(t.requests > 0 && { requests: t.requests, peakInput: t.peakInput }),
      errorStatus: null, retry: status === 'error' && failure === 'other', ...(status === 'error' && { failure: failure ?? 'other' }) });
  }
  /** pi 的 abort 等它真停下才回包；回包或 agent_settled 才算停，等不到就杀进程组。 */
  private abort(t: Turn): void {
    if (t.ended || t.aborted) return;
    t.aborted = true; t.controller.abort();
    if (t.session) this.request(t.session, { type: 'abort' }, () => this.finish(t, 'aborted'));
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
    this.port.close();
  }
}
