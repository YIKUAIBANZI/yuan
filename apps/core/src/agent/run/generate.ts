import { setTimeout as delay } from 'node:timers/promises';
import { MAIN_CONV } from '@yuan/shared';
import type { AssistantMessage } from '@yuan/shared';
import { providerSpec } from '../brain/api-models.ts';
import { isCli, SWITCH_NOW } from '../brain/chain.ts';
import type { Link } from '../brain/chain.ts';
import { specOf } from '../brain/custom.ts';
import type { BrainFailure, BrainId } from '../brain/types.ts';
import { logCall, logMemory } from '../../log.ts';
import { ROLES } from '../../metrics/calls.ts';
import { monthFull } from '../../metrics/month.ts';
import { readArchive } from '../../memory/archive.ts';
import { resolveKey } from '../../secrets.ts';
import { ACK_THRESHOLD, ACK_TIMEOUT_MS, ackCandidate, defaultAckJudge, saidTail } from '../ack.ts';
import { runAttempt } from './attempt.ts';
import { monthFullText, NO_BRAIN, NO_CONNECTION, NO_KEY, NO_MODEL, PERMANENT_FAILURES } from './failures.ts';
import type { Result, Turn } from './turn.ts';
import type { RunState } from './state.ts';
import type { ToolDeps } from './toolbox.ts';

/** 首选那家这一轮为什么没答，拼进给看不了图的接手者的提示。 */
const FELL: Record<BrainFailure, string> = { timeout: '这一轮没响应', rate_limit: '额度用完了', auth: '登录失效了', spawn: '起不来', other: '这一轮出错了' };
/** 主人只是应一声：不进前台，由 core 在他那句上点 👍。判不了、判得慢、拿不准、判的时候他又说了话，都照常交给前台。 */
export async function acked(state: RunState, turn: Turn): Promise<Result | null> {
  const { ledger, dataDir, config, env, runSecurity } = state.options;
  if (turn.source !== 'chat' || ledger.db.prepare('SELECT 1 FROM brain_waits WHERE conv=?').get(turn.conv ?? MAIN_CONV)) return null;
  const owner = ackCandidate(ledger, turn.batch, turn.episodeId);
  if (owner === null) return null;
  const judge = state.options.ackJudge !== undefined ? state.options.ackJudge
    : monthFull(ledger, config, state.now()) !== null ? null : await defaultAckJudge(config, { env, ...(runSecurity && { runSecurity }) });
  if (!judge) return null;
  // 元上一句真说出口的话；点过的表情不算，那不是在跟他说事。
  const said = readArchive(dataDir, config.agent.device_id).findLast((e): e is AssistantMessage => e.type === 'assistant_message' && e.reaction_to === undefined && e.conv === turn.conv
    && (state.options.historyScope !== 'thread' || e.thread_id === turn.threadId))?.text ?? '';
  const size = turn.batch.length;
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  let p: number;
  try {
    const call = await judge.judge({ said: saidTail(said), owner }, AbortSignal.any([AbortSignal.timeout(ACK_TIMEOUT_MS), state.stopping.signal, turn.abort.signal]));
    logCall(ledger, dataDir, config.timezone, { turn_id: turn.id, episode_id: turn.episodeId, role: ROLES.ack, provider: call.provider, model: call.model, attempt: 1,
      usage: call.usage, ttft_ms: null, duration_ms: ms(), stop_reason: 'stop' }, state.now());
    p = call.p;
  } catch (error) {
    logMemory(dataDir, config.timezone, { type: 'ack_failed', turn_id: turn.id, judge: judge.name, ms: ms(), message: error instanceof Error ? error.message : String(error) });
    return null;
  }
  const acked = p >= ACK_THRESHOLD && turn.batch.length === size && !turn.abort.signal.aborted;
  logMemory(dataDir, config.timezone, { type: 'ack_gate', turn_id: turn.id, judge: judge.name, p, ms: ms(), acked });
  // 当没话说交给 finish：它在主人最后那句上点 👍。
  return acked ? { kind: 'silent', text: '' } : null;
}
export async function generate(deps: ToolDeps, turn: Turn): Promise<Result> {
  const { state } = deps;
  const { config, env, runSecurity, ledger, retryDelaysMs = [1000, 2000, 4000] } = state.options;
  // 停、或 core 关闭都会打断重试前的等待。
  const signal = AbortSignal.any([state.stopping.signal, turn.abort.signal]);
  if (state.options.toolsReady && !signal.aborted) await Promise.race([state.options.toolsReady(), new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
  // 只有走 API 的几家用它；光靠本机 agent 的不加载。
  const apiBrain = async () => (await import('../brain/api.ts')).ApiBrain;
  const deepseek: Link[] = [];
  let missing: string | undefined;
  // 这个月花到上限了：走 API 的几家这一轮都不在场，订阅的照走。
  const full = monthFull(ledger, config, state.now());
  for (const selected of full === null ? [config.models.router, config.models.fallback] : []) {
    if (!selected) continue;
    const provider = config.providers[selected.provider];
    if (!provider) continue;
    const apiKey = await resolveKey(provider, { env, runSecurity });
    if (!apiKey) { missing ??= NO_KEY; break; }
    deepseek.push({ brain: new (await apiBrain())({ id: 'deepseek', spec: providerSpec(selected, provider), apiKey, dataDir: state.options.dataDir }), model: selected.model, provider: selected.provider,
      ...(selected.thinking !== undefined && { effort: selected.thinking }) });
  }
  if (!config.models.router) missing = NO_MODEL;
  // 配置文件那家没配好也算在场：排第一时别家答的照旧带小标。
  const api = new Map<BrainId, Link[]>(full === null ? [['deepseek', deepseek]] : []);
  // 主人加的模型：日志和 model_calls 里 provider 记它的 id，model 记模型 ID。没存密钥的这一轮不算在场。
  for (const m of full === null ? state.models.list() : []) {
    const apiKey = await state.models.keys.get(m.id);
    if (apiKey) api.set(m.id, [{ brain: new (await apiBrain())({ id: m.id, spec: specOf(m), apiKey, dataDir: state.options.dataDir }), model: m.model, provider: m.id }]);
  }
  const { preferred, links, own } = await state.chain.links(api, turn.bot?.brain);
  if (!links.length && full !== null && state.chain.ready().some((id) => !isCli(id))) return { kind: 'failed', waitForBrain: true, text: monthFullText(full) };
  // 配置文件那家被主人从次序里拿掉了，它没配好就不是原因。
  if (!links.length) return { kind: 'failed', waitForBrain: true, text: state.chain.order().includes('deepseek') ? missing ?? NO_MODEL : NO_BRAIN };
  let permanent: string | undefined;
  const down = state.chain.isDown(preferred);
  let standIn = down ? `${state.brainLabel(preferred)} ${FELL[down]}` : undefined;
  for (const [i, link] of links.entries()) {
    const cli = isCli(link.brain.id);
    let failure: BrainFailure = 'other';
    // CLI 崩了在本家再试一次；走 API 的照旧退避重试四次。
    for (let attempt = 1; attempt <= (cli ? 2 : 4) && !signal.aborted; attempt++) {
      const result = await runAttempt(deps, turn, link.brain, link.provider, link.model, link.effort, attempt,
        link.brain.id !== preferred, link.brain.id === preferred ? undefined : standIn);
      if (signal.aborted) break;
      if (result.ok) {
        ledger.db.prepare('UPDATE turns SET brain=? WHERE id=?').run(link.brain.id, turn.id);
        if (own) state.chain.up(link.brain.id); else state.chain.answered(turn.via, turn.id, link.brain.id, preferred);
        return { kind: result.text || result.pins.length ? 'replied' : 'silent', text: result.text, pins: result.pins, ...(result.splits && { splits: result.splits }), ...(link.brain.id !== preferred && { brain: link.brain.id }) };
      }
      failure = result.failure ?? 'other';
      permanent ??= result.status === undefined || result.status === null ? undefined : PERMANENT_FAILURES[result.status];
      if (cli && SWITCH_NOW.has(failure)) { state.chain.fell(link.brain.id, failure); break; }
      // 本机 agent 想的上限已经给足，再等一轮只会让主人多等几分钟；直接换，但不记倒下，下一轮还先问它。
      if (cli && failure === 'timeout') break;
      if (!result.retry) break;
      if (attempt < 4 && !cli) {
        try { await delay(retryDelaysMs[attempt - 1] ?? [1000, 2000, 4000][attempt - 1], undefined, { signal }); }
        catch { break; }
      }
    }
    if (signal.aborted) break;
    if (link.brain.id === preferred) standIn ??= `${state.brainLabel(preferred)} ${FELL[failure]}`;
    const next = links[i + 1];
    if (next && next.brain.id !== link.brain.id) state.chain.logSwitch(turn.via, turn.id, link.brain.id, next.brain.id, failure);
  }
  return signal.aborted ? { kind: 'stopped', text: '' } : { kind: 'failed', waitForBrain: true, text: permanent ?? NO_CONNECTION };
}
