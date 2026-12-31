// 左栏的对话：列、开、改、收起。主线不建行，列表里永远排第一。
import { statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { MAIN_CONV, type AgentStatus, type ArchiveEvent, type ArchivedItem, type ConversationAgent, type ConversationPatch, type ConversationView, type ConversationsResponse, type CoreEvent, type NewConversation } from '@yuan/shared';
import { plainReply } from '@yuan/shared/choices';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import { archiveView, readArchive } from '../memory/archive.ts';
import type { Yuan } from '../agent/yuan.ts';
import { agentOf } from '../agent/brain/catalog.ts';
import type { Catalogs } from '../workers/models.ts';
import type { DirectAgents } from '../direct/run.ts';
import type { Bots } from '../bots/service.ts';
import { liveBots, type Bot } from '../bots/store.ts';
import { agentRoot, archivedConvs, archiveTree, autoTitle, byYuan, convThread, eventsOf, getArchived, getConv, insertConv, liveConvs, restoreRow, seedOf, type ConvRow } from './store.ts';
import { conclude } from './side.ts';

export type ConversationsDeps = { ledger: Ledger; writer: MemoryWriter; config: Config; dataDir: string; yuan: Yuan; direct: DirectAgents; bots: Bots; catalogs: Catalogs; emit: (e: CoreEvent) => void; now?: () => Date };
export type ConvError = { error: string; status: 400 | 404 | 409 };

const said = (e: ArchiveEvent): boolean => (e.type === 'user_message' && !e.channel?.startsWith('schedule:')) || (e.type === 'assistant_message' && e.reaction_to === undefined);

export class Conversations {
  private readonly deps: ConversationsDeps;
  constructor(deps: ConversationsDeps) { this.deps = deps; }
  private now(): Date { return this.deps.now?.() ?? new Date(); }
  changed(): void { this.deps.emit({ type: 'conversations.changed', data: {} }); }

  /** 主线或一条没收起的对话。 */
  has(conv: string): boolean { return conv === MAIN_CONV || getConv(this.deps.ledger.db, conv) !== undefined; }
  /** 元答的（主线、主线下的旁聊、bot 的对话和它的旁聊）还是本机 agent 答的。 */
  private direct(conv: string): boolean { const row = getConv(this.deps.ledger.db, conv); return row !== undefined && !byYuan(this.deps.ledger.db, row); }
  /** bot 的对话或它的旁聊：哪个 bot。 */
  private botOf(row: ConvRow, bots: Map<string, Bot>): Bot | undefined { return bots.get(row.kind === 'bot' ? row.id : row.parent_id ?? ''); }
  state(conv: string): 'idle' | 'running' | 'failed' { return conv === MAIN_CONV ? this.deps.yuan.status : this.direct(conv) ? this.deps.direct.state(conv) : this.deps.yuan.convState(conv); }
  failure(conv: string): string | undefined {
    if (conv === MAIN_CONV) return this.deps.yuan.failureText;
    return this.direct(conv) ? this.deps.direct.failure(conv) : this.state(conv) === 'failed' ? '这一轮没答上来，再说一次试试。' : undefined;
  }
  status(conv: string): AgentStatus {
    if (conv === MAIN_CONV) return this.deps.yuan.agentStatus();
    return this.direct(conv) ? this.deps.direct.status(conv) : this.deps.yuan.agentStatus(conv);
  }
  stop(conv: string): Promise<'stopped' | 'idle'> {
    if (conv === MAIN_CONV) return this.deps.yuan.stop('web');
    return this.direct(conv) ? this.deps.direct.stop(conv) : this.deps.yuan.stop('web', conv);
  }

  list(): ConversationsResponse {
    const { ledger, config, dataDir } = this.deps;
    const { chat } = archiveView(dataDir, config.agent.device_id);
    const last = (conv: string): ConversationView['last'] => {
      const e = chat.get(conv)?.findLast(said);
      return e ? { text: e.type === 'assistant_message' ? plainReply(e.text) : e.text, at: e.occurred_at, mine: e.type === 'user_message' } : null;
    };
    const main: ConversationView = { id: MAIN_CONV, kind: 'main', title: config.agent.name, parent: null, pinned: true, position: 0,
      status: this.state(MAIN_CONV), doing: this.status(MAIN_CONV).doing, last: last(MAIN_CONV) };
    const rows = liveConvs(ledger.db);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const bots = new Map(liveBots(ledger.db).map((b) => [b.conv, b]));
    const views = rows.map((row): ConversationView => {
      const now = this.status(row.id);
      const root = agentRoot(ledger.db, row);
      const bot = this.botOf(row, bots);
      const parent = row.parent_id === null ? undefined : row.parent_id === MAIN_CONV ? main : byId.get(row.parent_id);
      return { id: row.id, kind: row.kind, title: row.kind === 'bot' && bot ? bot.name : row.title, parent: row.parent_id,
        ...(root?.agent && { agent: { id: root.agent, label: agentOf(root.agent)?.label ?? root.agent, cwd: root.cwd as string,
          model: row.model ?? root.model, effort: row.effort ?? root.effort, models: this.deps.catalogs.peek(root.agent) } }),
        ...(bot && { bot: { id: bot.id, name: bot.name } }),
        // 旁聊跟着它上面那条在哪一区。
        pinned: row.kind === 'side' ? Boolean(parent && (parent === main || (parent as ConvRow).pinned)) : row.pinned === 1,
        position: row.position, status: this.state(row.id), doing: now.doing, ...(now.state === 'think' && now.brain && { brain: now.brain }), last: last(row.id), ...(row.task === 1 && { task: true as const }) };
    });
    return { conversations: [main, ...views], agents: this.agents() };
  }

  /** 能开直连对话的：本机装了、能走 ACP 的；模型页连上的排前面。 */
  agents(): ConversationAgent[] {
    const { chain } = this.deps.yuan;
    const order = chain.order();
    const ids = chain.shelf.installed().filter((id) => agentOf(id)?.transports.includes('acp'));
    const rank = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
    return ids.sort((a, b) => rank(a) - rank(b)).map((id) => {
      const down = chain.isDown(id) === 'auth';
      return { id, label: agentOf(id)?.label ?? id, ok: !down, word: down ? '未登录' : order.includes(id) ? '已连接' : '已安装' };
    });
  }

  open(input: NewConversation): ConversationView | ConvError {
    const { ledger } = this.deps;
    const at = this.now().toISOString();
    let row: ConvRow;
    if (input.kind === 'side') {
      const parent = input.parent === MAIN_CONV ? undefined : getConv(ledger.db, input.parent);
      if (input.parent !== MAIN_CONV && parent?.kind !== 'agent' && parent?.kind !== 'bot') return { error: '旁聊只能挂在主线、直连对话或 bot 的对话下面', status: parent ? 400 : 404 };
      if (input.task !== undefined && input.parent !== MAIN_CONV) return { error: '任务只能挂在主线下面', status: 400 };
      const seed = this.sideSeed(input.parent);
      row = insertConv(ledger.db, { kind: 'side', parent: input.parent, ...(seed && { seed }), ...(input.task !== undefined && { task: autoTitle(input.task) }), at });
    } else {
      if (!this.agents().some((a) => a.id === input.agent)) return { error: '本机没有这个 agent', status: 400 };
      if (!isAbsolute(input.cwd) || !statSync(input.cwd, { throwIfNoEntry: false })?.isDirectory()) return { error: '文件夹不存在', status: 400 };
      row = insertConv(ledger.db, { kind: 'agent', parent: null, agent: input.agent, cwd: input.cwd, at });
    }
    this.changed();
    return this.list().conversations.find((c) => c.id === row.id) as ConversationView;
  }

  /** 元应主人的话在 parent（主线或 bot 的对话）下面开一条旁聊：名字元起，种子后面接上主人要在那边说的事。元在那边不先开口。上面那条正好收起了就开不了。 */
  openSide(parent: string, title: string, about: string): string | undefined {
    if (!this.has(parent)) return undefined;
    const row = insertConv(this.deps.ledger.db, { kind: 'side', parent, title, seed: this.sideSeed(parent, about), at: this.now().toISOString() });
    this.changed();
    return row.id;
  }

  /** 开旁聊那一刻带走的：上面那条的摘要加最近几轮原话；元开的再接上要说的那件事，主人过去接着说时元知道是哪件。 */
  private sideSeed(parent: string, about?: string): string {
    const { ledger, config, dataDir, yuan } = this.deps;
    const other = this.otherOf(parent === MAIN_CONV ? undefined : getConv(ledger.db, parent));
    const recent = seedOf(eventsOf(readArchive(dataDir, config.agent.device_id), parent), yuan.summaryOf(parent), other);
    return about === undefined ? recent : [recent, `主人要在这里说的那件事：\n${about}`].filter(Boolean).join('\n\n');
  }

  patch(conv: string, p: ConversationPatch): ConversationView | ConvError {
    const { ledger } = this.deps;
    if (conv === MAIN_CONV) return { error: '主线不能改', status: 400 };
    const row = getConv(ledger.db, conv);
    if (!row) return { error: '没有这条对话', status: 404 };
    if ((p.model !== undefined || p.effort !== undefined) && !agentRoot(ledger.db, row)) return { error: '这条对话不能挑模型', status: 400 };
    // bot 的对话：标题就是 bot 的名字，永远在上区。
    if (row.kind === 'bot' && p.pinned !== undefined) return { error: 'bot 的对话不能挪出上区', status: 400 };
    if (row.kind === 'bot' && p.title !== undefined) {
      const r = this.deps.bots.patch(row.bot_id as string, { name: p.title });
      if ('error' in r) return r;
    }
    const sets = Object.entries({ title: row.kind === 'bot' ? undefined : p.title, pinned: p.pinned === undefined ? undefined : p.pinned ? 1 : 0, position: p.position, model: p.model, effort: p.effort })
      .filter(([, v]) => v !== undefined);
    if (sets.length) ledger.db.prepare(`UPDATE conversations SET ${sets.map(([k]) => `${k}=?`).join(',')} WHERE id=?`).run(...sets.map(([, v]) => v), conv);
    this.changed();
    return this.list().conversations.find((c) => c.id === conv) as ConversationView;
  }

  /** 收起：旁聊带一句结论回父对话；直连对话连同它的旁聊一起收（旁聊不再回结论），进程杀掉。 */
  async archive(conv: string): Promise<ConvError | undefined> {
    const { ledger } = this.deps;
    if (conv === MAIN_CONV) return { error: '主线不能收起', status: 400 };
    const row = getConv(ledger.db, conv);
    if (!row) return { error: '没有这条对话', status: 404 };
    if (row.kind === 'bot') return this.deps.bots.retire(row.bot_id as string);
    if (row.kind === 'side') {
      const text = await this.conclusionOf(row);
      // 等结论的时候它已经被收走了（连点两下、上面那条收起）：结论归先收的那次。
      if (!getConv(ledger.db, conv)) return undefined;
      if (text !== undefined) this.bringBack(row, text);
    }
    // 收起以后就认不出它归谁答了，先记下。
    const direct = this.direct(conv);
    const closed = archiveTree(ledger.db, conv, this.now().toISOString());
    this.changed();
    for (const id of closed) await (direct ? this.deps.direct.reap(id) : this.deps.yuan.stop('web', id));
    return undefined;
  }

  /**
   * 归档页的两组。旁聊只列主人说过话、上面那条还在的：上面那条也在归档里的，跟着它回来。
   */
  archived(): { agent: ArchivedItem[]; side: ArchivedItem[] } {
    const { ledger, config, dataDir } = this.deps;
    const first = new Map<string, string>();
    for (const e of readArchive(dataDir, config.agent.device_id)) {
      if (e.type === 'user_message' && !e.channel?.startsWith('schedule:') && e.conv && !first.has(e.conv)) first.set(e.conv, e.text);
    }
    const label = (row: ConvRow) => agentOf(row.agent as string)?.label ?? (row.agent as string);
    const bots = new Map(liveBots(ledger.db).map((b) => [b.conv, b]));
    const titleOf = (row: ConvRow) => row.kind === 'bot' ? bots.get(row.id)?.name ?? '' : row.title || (first.has(row.id) ? autoTitle(first.get(row.id) as string) : label(row));
    const agent: ArchivedItem[] = [];
    const side: ArchivedItem[] = [];
    for (const row of archivedConvs(ledger.db)) {
      const at = row.archived_at as string;
      // bot 的对话在 bot 那一组（Bots.archived）。
      if (row.kind === 'bot') continue;
      if (row.kind === 'agent') {
        agent.push({ id: row.id, title: titleOf(row), note: `${label(row)} · ${basename(row.cwd as string)}`, agent: label(row), archived_at: at });
        continue;
      }
      const parent = row.parent_id === MAIN_CONV ? undefined : getConv(ledger.db, row.parent_id as string);
      if ((row.parent_id !== MAIN_CONV && !parent) || !first.has(row.id)) continue;
      side.push({ id: row.id, title: titleOf(row), note: parent ? titleOf(parent) : config.agent.name, archived_at: at });
    }
    return { agent, side };
  }

  /** 放回左栏。旁聊要等它上面那条先回来；归档时留在上面那条里的结论不动。bot 的对话随 bot 恢复（Bots.restore）。 */
  restore(kind: 'agent' | 'side', id: string): ConvError | undefined {
    const { db } = this.deps.ledger;
    const row = getArchived(db, id, kind);
    if (!row) return { error: '没有这条归档', status: 404 };
    if (row.kind === 'side' && row.parent_id !== MAIN_CONV && !getConv(db, row.parent_id as string)) return { error: '先恢复它上面那条对话', status: 400 };
    restoreRow(db, row);
    this.changed();
    return undefined;
  }

  /** 旁聊里跟主人说话的是谁：上面那条的那家 agent、那个 bot，或者元。 */
  private otherOf(parent: ConvRow | undefined): string {
    if (parent?.kind === 'agent') return agentOf(parent.agent as string)?.label ?? (parent.agent as string);
    if (parent?.kind === 'bot') return liveBots(this.deps.ledger.db).find((b) => b.conv === parent.id)?.name ?? this.deps.config.agent.name;
    return this.deps.config.agent.name;
  }

  private conclusionOf(row: ConvRow): Promise<string | undefined> {
    const { ledger, config, dataDir, yuan } = this.deps;
    const other = this.otherOf(row.parent_id === MAIN_CONV ? undefined : getConv(ledger.db, row.parent_id as string));
    return conclude(eventsOf(readArchive(dataDir, config.agent.device_id), row.id), other, (system, prompt) => yuan.conclusionModel(system, prompt));
  }

  /** 旁聊的一句结论落进父对话：不起一轮、不发渠道。 */
  private bringBack(row: ConvRow, text: string): void {
    const { ledger, writer, emit } = this.deps;
    const parent = row.parent_id as string;
    const thread = parent === MAIN_CONV ? 'thr-main' : convThread(parent);
    // 回复要挂一条来话：记一条已处理的，来源是 side，不叫醒谁。
    const id = newId('inb');
    ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at,conv) VALUES (?,'side',?,?,1,?,?)")
      .run(id, thread, text, this.now().toISOString(), parent === MAIN_CONV ? null : parent);
    const turnId = `turn-${id}`;
    const extra = { ...(parent !== MAIN_CONV && { conv: parent }), side: { conv: row.id, title: row.title, ...(row.task === 1 && { task: true as const }) } };
    const event = writer.assistant(text, turnId, [id], thread, 'web', true, undefined, undefined, extra);
    ledger.publish(event);
    emit({ type: 'chat.done', data: { turn_id: turnId, event_id: event.event_id, text, ok: true, thread_id: thread, ...(parent !== MAIN_CONV && { conv: parent }) } });
  }
}
