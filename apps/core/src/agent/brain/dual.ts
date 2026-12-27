// 同一家订阅 CLI 的两条路：原生流能用就用原生，用不了退到这家的 ACP（Banz 定）。
// 只有「没装」和「还没出一个字一个工具就起不来」算用不了；限流、没登录两条路是同一个账号，换路没用，照原样交给降级链。
import type { BrainTransport, LinkMode } from '@yuan/shared';
import { HEALTH_EVERY_MS } from './chain.ts';
import type { QuotaReading } from '../../workers/quota.ts';
import type { Availability, BrainAbout, BrainLogin, BrainModel, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult, BrainWarm } from './types.ts';

/** mode：主人在看板选的连接方式，每轮现读；选定原生或 ACP 就只走那条，起不来交给降级链。 */
export type DualBrainOptions = { native: BrainProvider; acp: BrainProvider; now?: () => number; retryMs?: number; mode?: () => LinkMode };

export class DualBrain implements BrainProvider {
  readonly id: BrainProvider['id'];
  readonly login?: (methodId?: string) => Promise<BrainLogin>;
  readonly readQuota?: () => Promise<QuotaReading[]>;
  readonly about?: () => Promise<BrainAbout>;
  private readonly native: BrainProvider;
  private readonly acp: BrainProvider;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly mode: () => LinkMode;
  private via: BrainTransport = 'native';
  /** 什么时候退到 ACP 的；过了 retryMs，下一轮先回原生试一次。只在内存里，重启从原生开始。 */
  private since = 0;
  /** 是一轮里握手没过才退的：这时原生的 detect 照样说装着、登着，不能凭它回原生。 */
  private handshake = false;
  constructor(o: DualBrainOptions) {
    this.native = o.native; this.acp = o.acp; this.id = o.native.id;
    this.now = o.now ?? Date.now; this.retryMs = o.retryMs ?? HEALTH_EVERY_MS; this.mode = o.mode ?? (() => 'auto');
    const login = o.native.login?.bind(o.native);
    if (login) this.login = login;
    const readQuota = o.native.readQuota?.bind(o.native);
    if (readQuota) this.readQuota = readQuota;
    const about = o.native.about?.bind(o.native);
    if (about) this.about = about;
  }
  transport(): BrainTransport { const m = this.mode(); return m === 'auto' ? this.via : m; }
  private current(): BrainProvider { return this.transport() === 'acp' ? this.acp : this.native; }
  get once(): BrainProvider['once'] {
    const provider = this.current();
    return provider.once?.bind(provider);
  }
  private fallBack(handshake: boolean): void { this.via = 'acp'; this.since = this.now(); this.handshake = handshake; }
  private waiting(): boolean { return this.via === 'acp' && this.now() - this.since < this.retryMs; }

  async detect(): Promise<Availability> {
    if (this.mode() !== 'auto') return this.current().detect();
    const native = await this.native.detect();
    if (!native.ok && native.missing) { this.fallBack(false); return this.acp.detect(); }
    if (!(this.handshake && this.waiting())) this.via = 'native';
    return native;
  }
  health(): Promise<Availability> { return this.current().health(); }
  listModels(): Promise<BrainModel[]> { return this.current().listModels(); }
  async refreshModels(): Promise<BrainModel[]> {
    const provider = this.current();
    const list = await provider.refreshModels?.();
    if (!list?.length || this.current() !== provider) return [];
    // 下次换连接也要重新询问，不能再拿另一条路上次缓存的旧型号。
    (provider === this.native ? this.acp : this.native).clearCache?.();
    return list;
  }
  availableCommands(): { name: string; description: string; hint?: string }[] { return this.current().availableCommands?.() ?? this.acp.availableCommands?.() ?? []; }
  clearCache(): void { this.native.clearCache?.(); this.acp.clearCache?.(); }
  async warm(w: BrainWarm): Promise<void> { await this.current().warm?.(w); }
  async close(): Promise<void> { await Promise.all([this.native.close(), this.acp.close()]); }

  startTurn(input: BrainTurnInput): BrainTurn {
    const m = this.mode();
    const onAcp = m === 'acp' || (m === 'auto' && this.waiting());
    let emitted = false; let aborted = false;
    const onEvent: BrainTurnInput['onEvent'] = (e) => {
      if (e.type === 'text' || e.type === 'tool_start' || e.type === 'tool_end') emitted = true;
      input.onEvent(e);
    };
    let turn = (onAcp ? this.acp : this.native).startTurn({ ...input, onEvent });
    const done = turn.done.then((r): BrainTurnResult | Promise<BrainTurnResult> => {
      if (onAcp || m === 'native') return r;
      // 原生还没开口就倒在起不来上：同一轮换 ACP 重跑，主人看不出来换过路。
      if (r.failure !== 'spawn' || emitted || aborted) { this.via = 'native'; return r; }
      this.fallBack(true);
      turn = this.acp.startTurn({ ...input, onEvent });
      return turn.done;
    });
    return { done, abort: () => { aborted = true; turn.abort(); }, steer: (id, text, at, images) => turn.steer(id, text, at, images) };
  }
}
