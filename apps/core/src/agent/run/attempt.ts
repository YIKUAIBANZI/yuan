import { asReaction, doingText, MAIN_CONV, REACTIONS } from '@yuan/shared';
import type { ArchiveEvent, ReplySplit } from '@yuan/shared';
import { dataBlock } from '../data.ts';
import { clipTools } from '../clip.ts';
import { replayHistory, replayTools } from '../replay-tools.ts';
import { mayBeProviderFailure, providerFailure } from '../brain/failure.ts';
import { isCli } from '../brain/chain.ts';
import { zeroUsage } from '../brain/types.ts';
import type { BrainEvent, BrainFailure, BrainMessage, BrainProvider, BrainTurn, BrainTurnResult } from '../brain/types.ts';
import { logCall, logContext } from '../../log.ts';
import { quotaSample, ROLES } from '../../metrics/calls.ts';
import { readArchive } from '../../memory/archive.ts';
import { readSummary } from '../../memory/summary.ts';
import { inboundImages } from '../attachments.ts';
import { assemble, contextText } from '../view.ts';
import { planBlock } from '../plans.ts';
import { waitsBlock } from '../../episodes/waits.ts';
import { learnedBlock } from '../../dream/learned.ts';
import { reportBlock } from '../../recents/review.ts';
import { recentsBlock } from '../../recents/store.ts';
import { heldNotice, noticeForTurn, pulseTurn } from '../../pulse/decisions.ts';
import { isFollow } from '../../pulse/store.ts';
import { ticketWork } from '../../bots/work.ts';
import { localWhen, sceneLine } from '../prompt.ts';
import { botScene, seedBlock, sessionKey, sideScene } from '../../conversations/side.ts';
import { stepTool } from '../steps.ts';
import { tasksRunning } from '../status.ts';
import { NON_WORK_TOOLS, markWork } from '../../episodes/episodes.ts';
import { briefed } from './brief.ts';
import { didLines } from './trace.ts';
import { selfRetryCards, selfSwitchTickets, stableFor, turnTools, type ToolDeps } from './toolbox.ts';
import { dispatchBlocks, ownerRules } from '../tools/tasks.ts';
import { lastChat, relayOf, type Pin, type ReplayState, type Turn } from './turn.ts';
import type { RunState } from './state.ts';

export const STREAM_IDLE_TIMEOUT_MS = 30_000;
/** 本机 agent 没在出字时（刚开跑、一段话说完）是在想：high 档实测首字 20–60 秒，中间常常一个事件都没有。 */
export const THINK_TIMEOUT_MS = 180_000;
const LOGIN_FRESH_MS = 10 * 60_000;
// 没有 Banz 的话（只有工人数据、汇报）的轮只能查，不能动手。
// 专岗交回的话起的轮也是这种，它在问时要能答它。
const READ_ONLY = new Set(['read_file', 'read_memory', 'recall', 'list_tasks', 'list_worker_tools', 'get_task', 'get_quota', 'web_search', 'web_fetch', 'list_waits', 'list_learned', 'read_activity', 'answer_bot']);
// 做交来的活那一轮带什么：干活的手和它这个岗的外部服务。记忆、清单、设置这些不带。
const ON_TICKET = new Set(['dispatch_task', 'list_worker_tools', 'ask_yuan', 'bash', 'read_file', 'write_file', 'web_fetch', 'web_search', 'skill', 'send_file', 'hand_back', 'ask_peer']);
// 只是答下一步问的一句：查得了，改不了已经交出去的东西。别的工具照样列着，由 blockTool 拦：它和做活那轮是同一段会话，清单一变就得换会话。
const ON_ASK = new Set(['ask_yuan', 'read_file', 'web_fetch', 'web_search', 'skill']);
// 清单叫醒的轮在只读之外还能判这一步、改清单。
const PLAN_TURN = new Set(['plan', 'judge_step']);
// 到岗、回头看那一轮主人还没说话：除了查，只能读自己的技能、提一条要他点头的定时。
const OPENER_TURN = new Set(['skill', 'propose_routine']);
// 换新会话时，最近这么多条回复带上那一轮「做过什么」。
const DID_REPLIES = 12;
// 只有主人发话的那一轮能用的，和只有手上正做着交来的活时能用的。
const CHAT_ONLY: Record<string, string> = { cancel_plan: '只有主人发话的这一轮能取消清单。', delegate_external_ai: '只有主人发话的这一轮能用外部 AI。', track_external_ai: '只有主人发话的这一轮能用外部 AI。', set_bot_pulse: '只有主人发话的这一轮能开关专岗的主动。' };
const TICKET_ONLY = new Set(['ask_yuan', 'ask_peer', 'hand_back']);

function onTool(state: RunState, turn: Turn, event: Extract<BrainEvent, { type: 'tool_start' | 'tool_end' }>): void {
  if (event.type === 'tool_start') {
    turn.steps.start(event.id, event.name, event.args);
    if (!NON_WORK_TOOLS.has(event.name)) markWork(state.options.ledger, turn.episodeId);
    turn.tools.set(event.id, doingText(stepTool(event.name), event.args && typeof event.args === 'object' ? event.args as Record<string, unknown> : {}));
  } else {
    turn.steps.end(event.id, event.name, event.result, event.isError);
    turn.tools.delete(event.id);
  }
  state.refreshStatus(turn.conv);
}
export async function runAttempt(deps: ToolDeps, turn: Turn, brain: BrainProvider, providerName: string, id: string, effort: string | undefined,
  attempt: number, switched: boolean, standIn?: string): Promise<{ ok: boolean; text: string; pins: Pin[]; splits?: ReplySplit[]; retry: boolean; status?: number | null; failure?: BrainFailure }> {
  const { state } = deps;
  const { config, dataDir, ledger, emit } = state.options;
  const fresh = state.chain.loggedIn.get(brain.id);
  if (fresh === undefined || fresh <= state.now().getTime()) {
    let available;
    try { available = await brain.detect(); }
    catch { return { ok: false, text: '', pins: [], retry: true, failure: 'other' }; }
    if (!available.ok) return { ok: false, text: '', pins: [], retry: false, failure: 'auth' };
    state.chain.loggedIn.set(brain.id, state.now().getTime() + LOGIN_FRESH_MS);
  }
  turn.asking = { label: state.brainLabel(brain.id), switched };
  state.refreshStatus(turn.conv);
  // 重试时按可变批重建上下文：之前插进来的话这次都在 pending 里。
  for (const b of turn.batch) turn.consumed.add(b.id);
  const batch = turn.batch;
  const batchIds = batch.map((b) => b.id);
  const threadId = turn.threadId;
  const otherPending = new Set(state.pendingOf(turn.conv).filter((p) => !batchIds.includes(p.id)).map((p) => p.id));
  const now = state.now();
  // 定时、学到的、等着的、刚过去的事只属于主线；日常聊天不再塞强追问指令，留给晨报/晚间收尾统一问。
  const onMain = turn.conv === undefined;
  // 提示词每次现读：看板里改了 SOUL.md，下一轮就生效。
  const stable = stableFor(state, turn.bot);
  const relay = relayOf(state.options.ledger, turn);
  const following = batch.some((b) => b.source === 'schedule' && isFollow(ledger.db, b.id));
  const line = sceneLine({ now, timezone: config.timezone, via: relay?.via ?? turn.via, ...(turn.scheduleName !== null && { schedule: turn.scheduleName }), tasksRunning: tasksRunning(ledger), reactions: turn.reacted });
  const waiting = ledger.db.prepare('SELECT 1 FROM brain_waits WHERE conv=?').get(turn.conv ?? MAIN_CONV);
  const previousTools = replayHistory(ledger.db, turn.id);
  const timing = batch.filter((b) => b.source === 'chat').map((b, i) => `第 ${i + 1} 条（${b.id}）：${localWhen(new Date(b.created_at), config.timezone)}`).join('\n');
  const recovery = [timing ? `本批消息的原发送时间（${config.timezone}）：\n${timing}\n按原顺序一起理解，后面的话可能修改前面的意思；「今天/明天」以对应消息的原发送日期为准。` : '',
    waiting ? '这是大脑中断后补回的积压消息。必要时说明这是迟到的回复，不要把旧请求当作刚刚发来。' : '',
    previousTools ? `中断前已经开始过的工具调用如下。已确认的动作不要重复执行；结果未知的先核实，核实不了就问主人，不得换参数重新发送同一动作。其余的，主人后来的话要求再做一次、或要看现在的结果，就重新调用，别拿这里的旧结果当新的。结果写着「截断」或「略」的：查看和跑命令的，要用到全文就用同样的参数再调一次；派工、发消息、发文件这类做过的动作，别为了看全文再调。\n${dataBlock('previous_tool_calls', previousTools)}` : ''].filter(Boolean).join('\n\n');
  const bot = turn.bot;
  const sceneLineWithRecovery = [line, recovery].filter(Boolean).join('\n\n');
  const where = bot ? `「${bot.name}」那条对话` : '主线';
  const side = !onMain && bot?.conv !== turn.conv;
  const chatScene = side ? sideScene(sceneLineWithRecovery, turn.seed ?? null, where, bot ? undefined : turn.task) : bot && !onMain ? botScene(sceneLineWithRecovery, bot.name, relay ? 'timer' : following && turn.source === 'schedule' ? 'follow' : 'owner') : sceneLineWithRecovery;
  const scoped = (e: ArchiveEvent) => e.conv === turn.conv && !otherPending.has(e.event_id) && (state.options.historyScope !== 'thread' || e.thread_id === threadId);
  const events = readArchive(dataDir, config.agent.device_id);
  const work=turn.workId ? ticketWork(ledger,turn.workId,turn.id,events,dataDir) : undefined;
  const scene=work ? sceneLineWithRecovery+'\n'+work.block : chatScene;
  const report = ledger.db.prepare("SELECT schedule_id FROM schedule_runs WHERE turn_id=? AND schedule_id IN ('sch-morning','sch-evening')").get(turn.id) as { schedule_id: string } | undefined;
  const chatOnMain = onMain && turn.source === 'chat';
  const waits = chatOnMain ? waitsBlock(ledger, config.timezone) : null;
  const recents = chatOnMain ? recentsBlock(ledger, config.timezone, now) : null;
  const asking = turn.batch.some((b) => b.source === 'assign' && b.id.startsWith('ask:'));
  const { workers } = state.options;
  const view = assemble({ stable, memory: work ? { index: '', profile: '', ...ownerRules(ledger, dataDir) } : state.memoryInput(), summary: work ? null : readSummary(ledger.db, state.scopeOf(threadId, turn.conv)),
    events: (work?.scope ?? events).filter(scoped), pendingIds: batchIds, tasks: state.threadTasks(threadId).filter(t=>!work || work.children.has(t.id)),
    scene, plans: work ? null : planBlock(ledger, threadId), waits,
    learned: chatOnMain ? learnedBlock(ledger, now, turn.id) : null,
    recents: chatOnMain ? recents : onMain && report ? reportBlock(ledger, config.timezone, now, report.schedule_id === 'sch-morning' ? 'morning' : 'evening') : null,
    standing: chatOnMain ? [{ name: '等回话的事', text: waits }, { name: '近期的事', text: recents }] : side && turn.seed && !work ? [{ name: '旁聊近况', text: seedBlock(turn.seed, where) }] : [],
    dispatch: workers && !work?.role && !asking ? dispatchBlocks({ ledger, workers, status: state.workerContext(), catalogs: deps.catalogs, externalTools: state.options.externalTools, forTicket: turn.ticket?.id }) : [],
    now: now.getTime() });
  state.lastContext = { turn_id: turn.id, at: now.toISOString(), layers: view.layers, prefix_hash: view.prefixHash, history_note: view.historyNote !== null };
  // 回复答过的来话也记上那一轮：插话的序号比会话记的大，但会话已经见过。
  const answered = new Map(view.history.flatMap((e) => e.type === 'assistant_message' ? e.inbound_ids.map((id): [string, string] => [id, e.turn_id]) : []));
  const answeredBy = ledger.db.prepare('SELECT brain FROM turns WHERE id=?').pluck();
  const did = didLines(ledger, dataDir, view.history.flatMap((e) => e.type === 'assistant_message' ? [e.turn_id] : []).slice(-DID_REPLIES));
  const batchSet = new Set(batchIds);
  const message = (e: ArchiveEvent): BrainMessage => {
    const images = e.type === 'user_message' ? inboundImages(ledger, e.event_id) : [];
    const turnOf = e.type === 'assistant_message' || e.type === 'tool_summary' ? e.turn_id : answered.get(e.event_id);
    // 轮号是告诉会话「这是你自己说的，不用补」：别家替答的那一轮不算它的，它自己那次没答成也结过账。
    const turnId = turnOf !== undefined && answeredBy.get(turnOf) === brain.id ? turnOf : undefined;
    const done = e.type === 'assistant_message' ? did.get(e.turn_id) : undefined;
    const text = batchSet.has(e.event_id) ? briefed(state, turn, e, events) : contextText(e);
    return { id: e.event_id, role: e.type === 'assistant_message' ? 'assistant' : 'user', text,
      at: Date.parse(e.occurred_at), seq: e.device_seq, ...(turnId && { turnId }), ...(images.length && { images }), ...(done && { did: done }) };
  };
  const available=turnTools(deps, turn).filter(t=>work?.role ? t.name==='ask_yuan' : !work || ON_TICKET.has(t.name) || t.name.startsWith('mcp__'));
  const tools = clipTools(replayTools(ledger.db, turn.id, available, (): ReplayState => ({ files: turn.files, made: turn.made, proposed: turn.proposed, routine: turn.routine, card: turn.card, opened: turn.opened,
    askedRecents: [...turn.askedRecents], ...(turn.ticket?.asked !== undefined && { asked: turn.ticket.asked, ...(turn.ticket.peer && { peer: turn.ticket.peer }) }), ...(turn.hand && { hand: turn.hand }) })), { dataDir, turnId: turn.id });
  // 批里有 Banz 的话、定时，或正做着元交来的活才算被指示；插话会改变它，所以调用时现算。回头看是它自己起的，不算。
  const instructed = () => turn.batch.some((b) => b.source === 'chat' || (b.source === 'schedule' && !following)) || turn.ticket !== undefined;
  const start = performance.now();
  let ttft: number | null = null;
  // 主人真正等的：从这批里他最早那句话落盘，到第一个字真发给他（扣住的 NO_REPLY 前缀不算），探登录、读流水、装配都在里面。
  // 在发出那刻取：后台轮出字后才插进来的话不算，否则会减出负数。
  let waitMs: number | null = null;
  let offset = 0; let streamedText = '';
  // 先做的短交代等回执与夜间门确认后一起发布，NO_REPLY 和夜里想说的话都不漏成 delta。
  const pulseRuns = turn.conv === undefined && turn.batch.every((b) => b.source === 'schedule') ? pulseTurn(ledger, turn.batch.map((b) => b.id)) : [];
  const bufferPulse = pulseRuns.length > 0;
  let bufferedText = '';
  let heldPulse = false;
  // 主人每插一句话，前面那段就按「一轮到此结束」各自收尾；to 是收尾那一刻已进模型的主人最后一句。
  // 消息在开头那刻归段：插话落在一条消息中间时，这条是插话前想好的，归前一段。
  // before：这条消息放出时主人中途说过话，看板从这条起把回复摆到那句下面。
  type Msg = { text: string; before?: string };
  type Seg = { msgs: Msg[]; to?: string };
  let seg: Seg = { msgs: [] }; const segs = [seg];
  // NO_REPLY 和整句一个表情都不能漏成 delta：一条消息的开头还像它们时先扣住。
  let reportedFailure: BrainFailure | undefined;
  let msg: Msg = { text: '' }; let held = ''; let holding = false;
  const bare = (t: string) => t.replace(/\uFE0F/g, '');
  const mayBeQuiet = (t: string) => 'NO_REPLY'.startsWith(t) || REACTIONS.some((r) => bare(r).startsWith(bare(t)));
  const quiet = (t: string) => t === 'NO_REPLY' || asReaction(t) !== null;
  // 已经出过字时主人的话到了，记下那句，下一条消息放出时从那里切；还没出字就不切，整条回复自然排在它后面。
  let cut: string | undefined;
  turn.interject = (id) => { if (offset > 0) cut ??= id; };
  const send = (text: string, before?: string) => {
    if (bufferPulse && !lastChat(turn)) { bufferedText += text; return; }
    if (bufferedText) { text = bufferedText + text; bufferedText = ''; }
    if (text) {
    if (turn.lane) return;
    if (offset === 0) { const asked = turn.batch.find((b) => b.source === 'chat'); waitMs = asked ? Date.now() - Date.parse(asked.created_at) : null; }
    emit({ type: 'chat.delta', data: { turn_id: turn.id, offset, text, ...(turn.conv !== undefined && { conv: turn.conv }), ...(before !== undefined && { before }) } }); offset += text.length; } };
  // 落盘时留下的消息之间隔一个空行，流式也在每条放出的消息前补上。
  const release = (text: string) => {
    holding = false; held = '';
    if (cut !== undefined) msg.before = cut;
    send(offset > 0 ? `\n\n${text}` : text, cut); cut = undefined;
  };
  let timedOut = false;
  const idleMs = state.options.streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  // 出字中途停 idleMs 才算卡死；没在出字时本机 agent 按想的上限等（测试缩短空闲时同比例缩短），按量付费的照旧。
  const thinkMs = isCli(brain.id) ? idleMs * (THINK_TIMEOUT_MS / STREAM_IDLE_TIMEOUT_MS) : idleMs;
  let talking = false;
  // 工具在跑（比如等 Banz 批权限）时不计时：CLI 期间照样发流事件，不能借此把计时重新拨起来。CLI 能并行调多个工具，所以计数。
  let running = 0;
  let run: BrainTurn | undefined;
  const onIdle = () => { timedOut = true; run?.abort(); };
  let timer = setTimeout(onIdle, thinkMs);
  const arm = () => { clearTimeout(timer); if (running === 0) timer = setTimeout(onIdle, talking ? idleMs : thinkMs); };
  const onEvent = (event: BrainEvent) => {
    if (event.type === 'tool_start') { running++; talking = false; arm(); }
    if (event.type === 'tool_end') { running--; arm(); }
    if (event.type === 'tool_start' || event.type === 'tool_end') { onTool(state, turn, event); return; }
    if (event.type === 'message_end') {
      if (event.steerId) {
        seg.to = lastChat(turn)?.id;
        turn.consumed.add(event.steerId);
        seg = { msgs: [] }; segs.push(seg);
      } else {
        const said = msg.text.trim();
        reportedFailure ??= providerFailure(said);
        if (holding && said && !quiet(said) && !providerFailure(said)) release(held);
        holding = false; held = '';
      }
      talking = false; arm();
      return;
    }
    if (event.type === 'text') talking = true;
    arm();
    if (event.type === 'message_start') {
      if (event.role === 'assistant') { msg = { text: '' }; seg.msgs.push(msg); held = ''; holding = true; }
      return;
    }
    if (event.type !== 'text') return;
    if (ttft === null) ttft = performance.now() - start;
    // 模型说的原样发出；状态以回执和结果卡为准，不改写说出口的话。
    const text = event.delta; streamedText += text; msg.text += text;
    if (holding && (mayBeQuiet(msg.text.trim()) || mayBeProviderFailure(msg.text))) { held += text; return; }
    if (holding) { release(held + text); return; }
    send(text);
  };
  // 本机 CLI 按会话键各开各的会话：旁聊不和主线共用一个。
  let result: BrainTurnResult;
  try {
    run = brain.startTurn({ channel: turn.conv === undefined ? turn.via : sessionKey(turn.workId ? turn.conv+'-work-'+turn.workId : turn.conv), turnId: turn.id,
      prompt: { stable, memory: view.memory, summary: view.summary, turn: view.turn, system: view.system, standing: view.standing },
      history: view.history.map(message), pending: view.pending.map(message), ...(view.historyNote !== null && { historyNote: view.historyNote }), ...(standIn !== undefined && { standIn }), tools, model: id, ...(effort !== undefined && { effort }), onEvent,
      // 取消整张清单要主人亲口说，清单叫醒和定时都不行；清单叫醒只能查、判这一步、改清单。
      blockTool: (name) => asking && !ON_ASK.has(name) ? '这一轮只是答下一步问的一句：能查，不能改已经交出去的东西。'
        : turn.source !== 'chat' && CHAT_ONLY[name] !== undefined ? CHAT_ONLY[name]
        : TICKET_ONLY.has(name) && !turn.ticket ? '工人还没都做完，这一轮只看汇报，不能问也不能交。' : instructed() || READ_ONLY.has(name) || (name === 'steer_task' && Object.keys(selfRetryCards(ledger, turn.batch) ?? {}).length > 0) || (name === 'takeover_task' && (selfSwitchTickets(ledger, turn.batch) ?? []).length > 0) ? undefined
        : following ? (OPENER_TURN.has(name) ? undefined : '回头看这一轮主人还没说话：只能看和说。')
        : turn.source === 'plan' ? (PLAN_TURN.has(name) ? undefined : '这一轮是清单叫醒：只能查、判这一步、改清单。')
        : turn.source === 'opener' ? (OPENER_TURN.has(name) ? undefined : '到岗这一轮主人还没说话：只能查，草稿写在回话里。') : '这一轮只有外部数据，没有主人的话：只能查，不能动手。' });
    turn.brain = run;
    result = await run.done;
  } catch {
    // 传输层可能直接抛出掉线异常，仍按失败交给降级链；不把它当成数据目录故障。
    run?.abort();
    result = { status: 'error', text: '', lastText: '', stopReason: 'error', usage: zeroUsage(), errorStatus: null, retry: true, failure: 'other' };
  } finally { clearTimeout(timer); turn.brain = undefined; turn.interject = undefined; turn.steps.failOpen(); turn.tools.clear(); }
  reportedFailure ??= providerFailure(result.lastText) ?? providerFailure(result.text);
  const stopReason = reportedFailure ? 'error' : result.stopReason;
  const failed = stopReason === 'error' || stopReason === 'aborted';
  logCall(ledger, dataDir, config.timezone, { turn_id: turn.id, episode_id: turn.episodeId, role: ROLES.brain, provider: providerName, model: id, attempt,
    usage: result.usage, ttft_ms: ttft, duration_ms: performance.now() - start, stop_reason: stopReason,
    requests: result.requests, peak_input_tokens: result.peakInput, ...(failed ? { error_status: result.errorStatus, error: result.error } : {}) });
  logContext(dataDir, config.timezone, { turn_id: turn.id, layers: view.layers, prefix_hash: view.prefixHash, history_note: view.historyNote !== null, memory_truncated: view.memoryTruncated, real_input: result.peakInput ?? null,
    wait_ms: waitMs });
  for (const q of result.quota ?? []) quotaSample(ledger, { who: `brain:${brain.id}`, ...q, ref: turn.id });
  const finished = result.status === 'finished' && reportedFailure === undefined;
  state.lastModelCall = { at: new Date().toISOString(), provider: providerName, model: id, ok: finished, stop_reason: stopReason,
    ...(!finished ? { error_status: result.errorStatus } : {}) };
  if (finished && result.text !== streamedText) throw new Error('ADR-012：assistant 发布文本与 delta 不一致');
  seg.to = lastChat(turn)?.id;
  // 每段最后一条整句一个表情就点上；流式出过的字主人已经看见了，不安静的话一律留下。
  const kept: Msg[] = []; let pins: Pin[] = [];
  for (const { msgs, to } of segs) {
    const said = msgs.filter((m) => m.text.trim());
    const emoji = asReaction(said.at(-1)?.text.trim() ?? '');
    if (emoji && to) pins = [...pins.filter((p) => p.to !== to), { emoji, to }];
    // 没人问的段（定时、工人数据起的轮）说 NO_REPLY 就整段不出声，不然会主动推一句半截话。
    if (!to && said.at(-1)?.text.trim() === 'NO_REPLY') continue;
    // 这段还没有主人的话可点（定时、工人数据起的轮）：表情就当一句话说。
    kept.push(...said.filter((m, i) => !quiet(m.text.trim()) || (emoji && !to && i === said.length - 1)));
  }
  let text = kept.map((m) => m.text).join('\n\n');
  if (finished && bufferPulse && !lastChat(turn)) {
    heldPulse = heldNotice(pulseRuns, state.now(), config.timezone);
    text = heldPulse ? '' : text || noticeForTurn(ledger, turn.id, turn.batch.map((b) => b.id));
    if (text) emit({ type: 'chat.delta', data: { turn_id: turn.id, offset: 0, text } });
  }
  const splits: ReplySplit[] = [];
  let at = 0;
  for (const m of kept) { if (m.before !== undefined && at > 0) splits.push({ at, before: m.before }); at += m.text.length + 2; }
  // 插话之后没再说出字：已有的字都摆到那句上面，不然看板读成「插话 → 回复」，顺序反了。
  if (cut !== undefined && text !== '') splits.push({ at: text.length, before: cut });
  // 空回复进流水后每轮都会带上，所以当失败重试。
  const ok = finished && (text !== '' || pins.length > 0 || result.lastText.trim() === 'NO_REPLY' || heldPulse);
  if (!ok) state.chain.loggedIn.delete(brain.id);
  return { ok, text: ok ? text : '', pins: ok ? pins : [], ...(ok && splits.length > 0 && { splits }), retry: timedOut || result.retry || reportedFailure === 'other', status: result.errorStatus,
    ...(!ok && { failure: timedOut ? 'timeout' as const : reportedFailure ?? result.failure ?? 'other' }) };
}
