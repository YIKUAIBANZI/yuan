import { existsSync, statSync } from 'node:fs';
import { MAIN_CONV, type Via } from '@yuan/shared';
import { isCli } from '../brain/chain.ts';
import { dataBlock } from '../data.ts';
import type { Ledger, Inbound } from '../../ledger/db.ts';
import { Tickets } from '../../ledger/tickets.ts';
import { emitInbox } from '../../ledger/inbox.ts';
import { logMemory } from '../../log.ts';
import { canSelfRetry, stuckCard } from '../../ledger/inbox-actions.ts';
import { selfSwitch } from '../../ledger/worker-quota.ts';
import { readArchive } from '../../memory/archive.ts';
import type { Catalogs } from '../../workers/models.ts';
import { WORKER_ENV_KEYS } from '../../workers/env.ts';
import { practice } from '../../bots/service.ts';
import { getConv } from '../../conversations/store.ts';
import { declinedProposals, getBot, liveBots, mcpFor, openProposals, type Bot } from '../../bots/store.ts';
import { botFolder } from '../../bots/folder.ts';
import { ripeDomains } from '../../bots/ripe.ts';
import { routineNames } from '../../bots/routines.ts';
import { askRefusal, askTool, assignTools } from '../../bots/assign.ts';
import { bridgeTools } from '../../agent-bridge/desk.ts';
import { pulseSources } from '../../pulse/store.ts';
import { oneLine } from '../../suggest/generate.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { ownerAsked } from '../../policy/asked.ts';
import { frontBudget } from '../hands/front.ts';
import { handTools } from '../hands/index.ts';
import { absolute, canRead, resolveHands, SHARE_DIRS } from '../hands/paths.ts';
import { handTool, othersCell, peersOf, peerTool, relayMandate } from '../../bots/relay.ts';
import { skillShelf } from '../skills.ts';
import { FRONT_RULES, readSoul, reportTickets, roleBlock, rosterBlock, stablePrompt } from '../prompt.ts';
import { attachFile } from '../turns.ts';
import { planView, stagePlans, type PlanDeps, type PlanTurn } from '../plans.ts';
import { dispatchPrep, taskTools } from '../tools/tasks.ts';
import { planTools, stepPrepare } from '../tools/plans.ts';
import { memoryTools } from '../tools/memory.ts';
import { waitTools } from '../tools/waits.ts';
import { activityTools } from '../tools/activity.ts';
import { learnedTools } from '../tools/learned.ts';
import { recentTools } from '../tools/recents.ts';
import type { ToolEnv, YuanTool } from '../types.ts';
import { pinTarget, pinWorker, said, type ToolTurn } from './turn.ts';
import type { RunState } from './state.ts';

/** 拼工具要用到、又不归它管的几样：工人能点名的模型、再排一遍队、停掉做某张票的那一轮。 */
export type ToolDeps = { state: RunState; catalogs: Catalogs; kick: () => void; stopTicket: (ticketId: string) => Promise<void> };

// bot 那几轮没有的：设置、真删、主动问主人、再建 bot、给专岗交活。这些只属于元。
const NOT_FOR_BOTS = new Set(['change_setting', 'undo_setting', 'propose_forget', 'wait_owner', 'list_waits', 'settle_wait', 'setup_delivery_team', 'create_bot', 'propose_bot', 'assign_bot', 'answer_bot', 'steer_bot']);

const ownerSpoke = (batch: Inbound[]) => batch.some((b) => b.source === 'chat' || b.source === 'schedule' || b.source === 'assign');
// 只有汇报、没有 Banz 的话的一轮：汇报里停在核实没过、还没续过的票，元可以自己续一次。返回 票 → 核实卡；有 Banz 的话时是 null。
export function selfRetryCards(ledger: Ledger, batch: Inbound[]): Record<string, string> | null {
  if (ownerSpoke(batch)) return null;
  const cards: Record<string, string> = {};
  for (const inbound of batch) {
    if (inbound.source !== 'report') continue;
    for (const { ticket_id } of reportTickets(ledger, inbound.id)) {
      const card = stuckCard(ledger, ticket_id);
      if (card && canSelfRetry(ledger, ticket_id)) cards[ticket_id] = card;
    }
  }
  return cards;
}
/** 同一种轮：汇报里停在额度上、元可以自己换一次人的票；有 Banz 的话时是 null。 */
export function selfSwitchTickets(ledger: Ledger, batch: Inbound[]): string[] | null {
  if (ownerSpoke(batch)) return null;
  return batch.filter((b) => b.source === 'report').flatMap((b) => reportTickets(ledger, b.id)).map((r) => r.ticket_id).filter((id) => selfSwitch(ledger, id));
}

/** 接力里问了、答了：步骤没动，看板那一行和群要跟着变。 */
export function relayMoved(state: RunState, ticketId: string): void {
  const plan = state.options.ledger.db.prepare('SELECT plan_id AS id FROM plan_steps WHERE ticket_id=?').get(ticketId) as { id: string } | undefined;
  if (plan) state.options.emit({ type: 'plan.updated', data: planView(state.options.ledger, plan.id) });
}
/** 清单变了：看板、收件箱、派工器、任务卡都要知道。 */
function planChanged(state: RunState, id: string): void {
  const { ledger, emit } = state.options;
  const view = planView(ledger, id);
  emit({ type: 'plan.updated', data: view });
  emitInbox(ledger, emit);
  for (const s of view.steps) if (s.ticket_id) state.options.taskUpdated?.(s.ticket_id);
  state.options.wakeEffects?.();
}
/** 轮外推进清单（票结束、启动、kick）：模型档位写清单时已经校验过，这里不再列。 */
function planDeps(state: RunState): PlanDeps | undefined {
  const { ledger, config, dataDir, workers } = state.options;
  if (!workers) return undefined;
  const prepare = dispatchPrep({ report: config.report, ledger, workers, status: state.workerContext(), dataDir, deviceId: config.agent.device_id, repoAliases: state.options.repoAliases,
    via: () => ledger.lastVia(), externalTools: state.options.externalTools, timezone: config.timezone, catalogs: null });
  return { prepare: stepPrepare(prepare), tickets: new Tickets(ledger, config.report) };
}
export function advancePlans(state: RunState): void {
  const deps = planDeps(state); if (!deps) return;
  const r = stagePlans(state.options.ledger, deps, state.now(), state.options.config.timezone);
  for (const m of r.missed) logMemory(state.options.dataDir, state.options.config.timezone, { type: 'plan_unjudged', ...m });
  for (const id of r.changed) planChanged(state, id);
}
/** 清单里那一步的两件：填交接单、问上一步。 */
function relayTools(state: RunState, turn: ToolTurn, env: ToolEnv): YuanTool[] {
  const t = turn.workId === undefined ? undefined : new Tickets(state.options.ledger).get(turn.workId);
  const m = t && relayMandate(t);
  if (!t || !m?.relay) return [];
  const peers = peersOf(state.options.ledger, t.id);
  return [handTool(m.acceptance, (path) => {
    const abs = absolute(env.hands, path);
    if (!canRead(env.hands, abs)) throw new Error(`${path} 交不了：不在${SHARE_DIRS}里。read_file 读得到的，先复制到工作目录再交；读不到的别绕，写进 open`);
    const cell = othersCell(state.options.ledger, m, abs);
    if (cell) throw new Error(`${path} 在「${cell.title}」那一格里，归${cell.by}，你只能读：写到 ${m.task_dir} 再交`);
    return abs;
  }, (hand) => { turn.hand = hand; for (const o of hand.outputs) if (!turn.files.includes(o.path)) env.attach(o.path); }),
  ...(peers.length ? [peerTool(peers, m.peer !== undefined, (question, peer) => { if (turn.ticket) { turn.ticket.asked = question; turn.ticket.peer = { ticket: peer.ticket, name: peer.name }; } })] : [])];
}
// 同一个会话里每轮的工具清单要一样：Codex 按工具名换线程，别家按它换进程。这一轮不该用的留在清单里，由 attempt 的 blockTool 拦。
export function turnTools(deps: ToolDeps, turn: ToolTurn): YuanTool[] {
  const { state } = deps;
  const catalogs = deps.catalogs;
  const { config, dataDir, ledger } = state.options;
  const archive = () => readArchive(dataDir, config.agent.device_id);
  const chatIds = () => turn.batch.filter(b => b.source === 'chat').map(b => b.id);
  // 批会随插话变长，所以执行时现读。「先做」那一轮派的活连回那一拍和他那句话，看板和汇报靠它认出是元先做的。
  const workSources = () => [...chatIds(), ...pulseSources(ledger, turn.batch.map(b => b.id))];
  const workers = state.options.workers;
  // 十来个工厂共用一份环境：resolveHands 要碰一串文件系统，一轮只算一次。
  const env = toolEnv(state, turn);
  const planTurn: PlanTurn = { ...(turn.bot && {botId:turn.bot.id}), id: turn.id, threadId: turn.threadId, episodeId: turn.episodeId,
    get srcEventIds() { return workSources(); }, get source() { return turn.source === 'chat' || turn.source === 'schedule' ? turn.source : 'plan'; } };
  // bot 派活没点名时先派给它自己定的那个工人。现查：主人会在这一轮没说完时换掉它，再让它派活。
  const defaultWorker = () => turn.bot && getBot(ledger.db, turn.bot.id)?.worker || undefined;
  // 主人 @ 的目标由工具层钉死。插话会添新的，所以执行时现算；只算进了模型的，元还没看到的插话改不了它正在派的活。
  const heard = () => said(archive(), turn.consumed);
  // 专岗在自己那条对话里只认它在那里派过的；元看得到全部。
  const ownConv = turn.bot && turn.conv;
  const plans = workers ? planTools({ conv: ownConv, forTicket: turn.ticket?.id, ledger, writer: state.options.writer, dataDir, deviceId: config.agent.device_id, turn: planTurn, catalogs, changed: (id) => { planChanged(state, id); queueMicrotask(()=>deps.kick()); }, deliver: (paths) => { for (const p of paths) if (statSync(p, { throwIfNoEntry: false })?.isFile()) env.attach(p); },
    deps: { prepare: stepPrepare(dispatchPrep({ defaultWorker, report: config.report, ledger, workers, status: state.workerContext(), dataDir, deviceId: config.agent.device_id, repoAliases: state.options.repoAliases,
      via: () => turn.via, externalTools: state.options.externalTools, timezone: config.timezone, catalogs })), tickets: new Tickets(ledger, config.report) } }) : [];
  const hands = (state.options.toolFactories ?? [handTools]).flatMap((f) => f(env));
  const all = [...(workers ? taskTools({ defaultWorker, pin: (args) => pinWorker(heard(), args), ledger, writer: state.options.writer, workers, status: state.workerContext(), dataDir, catalogs,
    report: config.report, deviceId: config.agent.device_id, turnId: turn.id, threadId: turn.threadId, repoAliases: state.options.repoAliases, externalTools: state.options.externalTools, timezone: config.timezone,
    get srcEventIds() { return workSources(); },
    // 假设：同 batch 多条 Banz 消息时，以流水顺序最后一条作为本次补一句原话。
    get banzText() { const ids = new Set(turn.batch.map((b) => b.id)); return archive().findLast(e => e.type === 'user_message' && ids.has(e.event_id))?.text; },
    selfRetry: () => selfRetryCards(ledger, turn.batch), selfSwitch: () => selfSwitchTickets(ledger, turn.batch),
    via: () => turn.via, stopTicket: (id) => { void deps.stopTicket(id); }, forTicket: turn.ticket?.id, conv: ownConv,
    wake: state.options.wakeEffects ?? (() => {}), updated: (id) => { state.options.taskUpdated?.(id); relayMoved(state, id); } }) : []),
    ...assignTools({ ledger, writer: state.options.writer, dataDir, deviceId: config.agent.device_id, turnId: turn.id, threadId: turn.threadId, via: () => turn.via, srcEventIds: workSources,
      pinBot: (bot) => pinTarget(heard(), 'bot', bot),
      changed: (id) => { state.options.taskUpdated?.(id); relayMoved(state, id); deps.kick(); } }),
    ...(turn.workId !== undefined ? [askTool({ refused: () => turn.ticket && askRefusal(ledger, turn.ticket), ask: (question) => { if (turn.ticket) { turn.ticket.asked = question; delete turn.ticket.peer; } } })] : []),
    ...relayTools(state, turn, env),
    ...plans,
    ...memoryTools({ ledger, writer: state.options.writer, dataDir, turnId: turn.id, batch: turn.batch, consolidateNow: state.options.consolidateNow, proposed: () => state.options.emit({ type: 'forgets.changed', data: {} }) }),
    ...bridgeTools(dataDir, turn.conv ?? MAIN_CONV, turn.id),
    ...waitTools({ ledger, turnId: turn.id, timezone: config.timezone, now: () => state.now(), changed: () => emitInbox(ledger, state.options.emit) }),
    ...learnedTools({ ledger, dataDir, writer: state.options.writer, turnId: turn.id, now: () => state.now() }),
    ...activityTools({ ledger, timezone: config.timezone, ...(turn.bot && { bot: turn.bot }), now: () => state.now(), emit: state.options.emit }),
    ...recentTools({ ledger, timezone: config.timezone, now: () => state.now(), srcEventIds: chatIds, deferAsked: (id) => { turn.askedRecents.add(id); } }),
    // 只催元：专岗本来就是干活的；清单叫醒和汇报那几轮派不了活。
    ...(workers && !turn.bot && (turn.source === 'chat' || turn.source === 'schedule') ? frontBudget(hands) : hands)];
  return turn.bot ? all.filter((t) => !NOT_FOR_BOTS.has(t.name)) : all;
}
// 默认的那个还没建时说一声，不然它每件活都去翻一次。
const folderLine = (dataDir: string, bot: Bot): string => { const { path } = botFolder(dataDir, bot); return existsSync(path) ? path : `${path}（还空着）`; };
// 取最早三张，不取最近的：名单在系统提示里，一变整个会话就得重开。
const firstJobs = (ledger: Ledger, bot: Bot): string[] =>
  (ledger.db.prepare("SELECT title FROM tickets WHERE (bot_id=? OR conv=?) AND title<>'[已忘掉]' ORDER BY rowid LIMIT 3").all(bot.id, bot.conv) as { title: string }[]).map((t) => oneLine(t.title));
/** 不变段：bot 那几轮换上它的岗位块、先列它名下的技能；元那几轮带专岗名单和提议的着落。 */
export function stableFor(state: RunState, bot: Bot | undefined): string {
  const { dataDir, ledger, config } = state.options;
  const crew = bot ? [] : liveBots(ledger.db);
  const soul = readSoul(dataDir, ledger, skillShelf(ledger, dataDir, { mine: bot?.skills ?? [], now: state.now(), timezone: config.timezone }));
  const saved=bot && practice(ledger,bot.id);
  return stablePrompt({ ...soul, crew: bot ? [roleBlock({ name: bot.name, role: bot.role, folder: folderLine(dataDir, bot), yuan: config.agent.name, routines: routineNames(ledger.db, bot) }),
    saved?.notes && dataBlock('bot_notes',saved.notes),
    saved?.checks && '交付前逐条核对岗位验法。'+dataBlock('bot_checks',saved.checks)].filter(Boolean).join('\n')
    : [FRONT_RULES, rosterBlock({ bots: crew.map((b) => { const f = botFolder(dataDir, b); return { ...b, folder: f.custom ? f.path : null, ...(!b.role.trim() && { did: firstJobs(ledger, b) }) }; }), open: openProposals(ledger.db), declined: declinedProposals(ledger.db, 10), ripe: ripeDomains(ledger.db, dataDir, state.now()) })].filter(Boolean).join('\n\n') });
}
function toolEnv(state: RunState, turn: ToolTurn): ToolEnv {
  const { dataDir, config, env, runSecurity, ledger, emit } = state.options;
  const childEnv: NodeJS.ProcessEnv = {};
  for (const k of WORKER_ENV_KEYS) if (env[k] !== undefined) childEnv[k] = env[k];
  const hands = resolveHands(dataDir, config);
  // 做交来的活时，命令和相对路径都从那件活的目录算起，不落在 workspace 根上。
  const work = turn.workId === undefined ? undefined : new Tickets(ledger).get(turn.workId);
  const dir = work && relayMandate(work).task_dir;
  return { dataDir, config, hands: dir ? { ...hands, workspace: dir } : hands, sandbox: state.options.workers?.sandbox ?? false,
    // 一轮能跑很久，中途改的设置当场就算。
    get policy() { return state.options.policy?.() ?? getPermissionPolicy(ledger); }, ...(state.options.approve && { approve: state.options.approve }),
    env: childEnv, runSecurity,
    turn: { turnId: turn.id, threadId: turn.threadId, via: turn.via, signal: turn.abort.signal, ...(turn.conv !== undefined && { conv: turn.conv }),
      who: { of: turn.ticket?.id ?? turn.conv ?? MAIN_CONV, name: turn.ticket?.title ?? turn.bot?.name ?? (turn.conv === undefined ? '主对话' : getConv(ledger.db, turn.conv)?.title || '另一段对话') } },
    mcp: mcpFor(ledger.db, turn.bot),
    ...(turn.bot && { bot: { id: turn.bot.id, name: turn.bot.name, conv: turn.bot.conv } }),
    madeBot: (bot) => { turn.made = bot; },
    handedOver: (handover) => { turn.handover = handover; },
    proposedBot: (proposal) => { turn.proposed = proposal; },
    proposedRoutine: (proposal) => { turn.routine = proposal; },
    proposedSkill: (card) => { turn.card = card; },
    openedSide: (side) => { turn.opened = side; },
    get banzText() { const ids = new Set(turn.batch.map((b) => b.id)); return readArchive(dataDir, config.agent.device_id).findLast((e) => e.type === 'user_message' && ids.has(e.event_id))?.text; },
    get chatIds() { return turn.batch.filter((b) => b.source === 'chat').map((b) => b.id); },
    ownerAsked: (asked) => ownerAsked(ledger, turn.id, asked),
    attach: (path) => {
      const file = attachFile(ledger, turn.id, path, state.now().toISOString());
      turn.files.push(path);
      emit({ type: 'agent.file', data: file });
      return file;
    } };
}
export async function warm(deps: ToolDeps, fallbackChannel?: Via): Promise<void> {
  const { state } = deps;
  const id = state.chain.chain().find((b) => !isCli(b) || state.chain.brains[b]);
  if (!id || !isCli(id)) return;
  const brain = state.chain.brains[id];
  if (!brain?.warm) return;
  const last = state.options.ledger.db.prepare("SELECT channel FROM brain_sessions WHERE brain = ? AND channel NOT LIKE 'conv-%' ORDER BY updated_at DESC LIMIT 1").get(id) as { channel: Via } | undefined;
  const channel = last?.channel ?? fallbackChannel;
  if (!channel) return;
  const link = await state.chain.link(id);
  if (!link) return;
  const tools = turnTools(deps, { id: 'warm', threadId: 'thr-main', via: channel, source: 'chat', batch: [], consumed: new Set(), files: [], abort: new AbortController(), episodeId: null, askedRecents: new Set() });
  await brain.warm({ channel, model: link.model, ...(link.effort !== undefined && { effort: link.effort }),
    stable: stableFor(state, undefined), tools });
}
