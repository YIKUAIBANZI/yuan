import { mountTaskPanel, taskPanelPlans } from './task-panel.ts';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { mountBoard, OAUTH_CALLBACK_PATH } from './board.ts';
import { confirmBody, consumeNonce, foreignOrigin, hostAllowed, issueNonce, jsonContent, sameOrigin } from './guard.ts';
import { messageBody, messageFields } from './message-body.ts';
import { cancelPlan, planView } from '../agent/plans.ts';
import { emitInbox } from '../ledger/inbox.ts';
import { mountUi } from './ui.ts';
import { mountTakeover } from './takeover.ts';
import { mountHealth } from '../health.ts';
import type { HealthResponse, TaskView } from '@yuan/shared';
import { streamSSE } from 'hono/streaming';
import { receiptViews } from '../ledger/receipts.ts';
import { pendingForgets } from './memory.ts';
import { bootstrapPaths, LEAN_ENDED, LEAN_PARTS, RECENT_MESSAGES } from '@yuan/shared';
import type { AgentStopResponse, ArchiveEvent, BootstrapResponse, Look, MessageSearchResponse, CoreEvent, MessagesResponse, ReplyNote, MetaResponse, RecordedResponse, StreamEvent, TasksResponse } from '@yuan/shared';
import type { Config } from '../config.ts';
import { listThreads } from '../ledger/threads.ts';
import { Tickets } from '../ledger/tickets.ts';
import { reportAbout, reportTickets } from '../ledger/accept.ts';
import type { Ledger } from '../ledger/db.ts';
import { platform } from '../platform/index.ts';
import { archiveView } from '../memory/archive.ts';
import { excerpt, searchArchive } from '../memory/search-index.ts';
import { plainReply } from '@yuan/shared/choices';
import { logFailure } from '../log.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import type { Yuan } from '../agent/yuan.ts';
import { commandCatalog, dispatchMessage, type CommandDispatchDeps } from '../commands/dispatch.ts';
import { tasksRunning } from '../agent/status.ts';
import { filesFor, runningTurnId, stepsFor } from '../agent/turns.ts';
import { folderOfLine, isVia, MAIN_CONV, withoutAbout, MAX_TEXT_LENGTH } from '@yuan/shared';
import { inboundFiles, parseUploads, saveInbox, withoutFileLines } from '../agent/attachments.ts';
import { folderRef, realFolder } from './folders.ts';
import { listSys, sentVia } from '../channels/sys.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import { mountEpisodes } from '../episodes/http.ts';
import { mountWelcome } from './welcome.ts';
import { sendFile } from './send-file.ts';
import { activityChanged } from '../activities/record.ts';
import { mountFeedback } from '../feedback/http.ts';
import { rating } from '../feedback/index.ts';
import { reactionsOf } from '../feedback/reactions.ts';
import type { Conversations } from '../conversations/service.ts';
import { getSetting } from '../settings/store.ts';
import { switchModel } from '../workers/peers.ts';

const stopBody = z.object({ conv: z.string() });

export function isLoopback(bind: string): boolean {
  return bind === 'localhost' || bind === '::1' || (isIP(bind) === 4 && bind.startsWith('127.'));
}
/** 手机走流量，任务不带事件明细：界面上不显示，用久了却占首屏九成。 */
const leanTask = (task: TaskView): TaskView => {
  // 工人的票没有单独的结束时间，看板从最后一条事件认；事件不带了，这里先认好。
  const at = task.ended_at ?? (task.ticket_status === 'ended' ? task.events.at(-1)?.at : undefined);
  return { ...task, events: [], ...(at !== undefined && { ended_at: at }) };
};

export class StreamHub {
  private readonly bootId = randomUUID();
  private seq = 0;
  private readonly buffer: StreamEvent[] = [];
  private readonly subscribers = new Set<(event: StreamEvent) => void>();
  readonly disconnects = new Set<() => void>();
  publish(event: CoreEvent): StreamEvent {
    const stored = { ...event, id: `${this.bootId}:${++this.seq}` };
    this.buffer.push(stored);
    if (this.buffer.length > 1000) this.buffer.shift();
    for (const subscriber of this.subscribers) subscriber(stored);
    return stored;
  }
  replay(lastId?: string): StreamEvent[] {
    const [boot, rawSeq] = lastId?.split(':') ?? [];
    if (boot !== this.bootId || !rawSeq || !/^\d+$/.test(rawSeq)) return [];
    const seq = Number(rawSeq);
    return this.buffer.filter((e) => Number(e.id.split(':')[1]) > seq);
  }
  subscribe(fn: (event: StreamEvent) => void): () => void {
    this.subscribers.add(fn); return () => { this.subscribers.delete(fn); };
  }
  close(): void { for (const disconnect of this.disconnects) disconnect(); }
}

type HttpOptions = { dataDir: string; config: Config; ledger: Ledger; writer: MemoryWriter; yuan: Yuan; hub: StreamHub; port: () => number; distDir?: string; wakeEffects?: () => void; health?: () => HealthResponse;
  /** 一条看板会话被撤了：是手机的话要当场断开。 */
  revoked?: (id: string) => void;
  /** 各模块自己的 /api 路由（日程、渠道、元页），要挂在下面前端兜底路由之前。 */
  mount?: (app: Hono) => void;
  /** 多对话：消息、状态、停都按 conv 分；不给就只有主线。 */
  convs?: Conversations;
  /** 统一命令与路由分发所需的额外依赖（live 设置、大脑切换、任务刷新等）。 */
  commands?: Partial<Pick<CommandDispatchDeps, 'live' | 'brain' | 'taskUpdated' | 'stopConv' | 'externalTools' | 'repoAliases'>> };
export function createHttpApp({ dataDir, config, ledger, writer, yuan, hub, port, distDir, wakeEffects, health, revoked, mount, convs, commands }: HttpOptions): Hono {
  const app = new Hono();
  app.onError((error, c) => c.json({ error: logFailure(dataDir, config.timezone, 'http_failed', error, { method: c.req.method, path: c.req.path }) }, 500));
  app.use('*', async (c, next) => {
    // 授权服务器只认 localhost 的回调地址；这条路只收回调，靠 state 防伪。
    const callback = c.req.method === 'GET' && c.req.path === OAUTH_CALLBACK_PATH && c.req.header('Host')?.toLowerCase() === `localhost:${port()}`;
    if (!hostAllowed(c, port()) && !callback) return c.text('Host 不允许', 403);
    await next();
  });
  app.use('*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      if (foreignOrigin(c, port())) return c.json({ error: 'Origin 不允许' }, 403);
      if (!jsonContent(c)) return c.json({ error: '需要 application/json' }, 415);
    }
    await next();
  });
  const { sessionLive } = mountBoard(app, { dataDir, ledger, hub, port, wakeEffects, ...(revoked && { revoked }), workers: () => yuan.workers,
    modelFor: (ticket, was, to) => yuan.workers && switchModel(yuan.workerContext(), yuan.workers, ticket, was, to) });
  mountTaskPanel(app, { ledger, timezone: config.timezone, hub, ...(convs && { convs }) });
  mountWelcome(app, ledger, config);
  mountEpisodes(app, ledger, { timezone: config.timezone, emit: (event) => hub.publish(event) });
  mountFeedback(app, ledger, (turnId) => activityChanged(ledger, (event) => hub.publish(event), turnId));
  mountUi(app, { ledger, workers: () => yuan.workers, workerContext: () => yuan.workerContext(), brains: () => yuan.chain.brains });
  if (health) mountHealth(app, health);
  const cmdDeps: CommandDispatchDeps = {
    dataDir, config, ledger, writer, yuan, emit: (event) => hub.publish(event),
    workers: () => yuan.workers, catalogs: yuan.catalogs, ...(wakeEffects && { wakeEffects }),
    ...commands,
  };
  mountTakeover(app, cmdDeps);
  app.get('/api/commands', (c) => {
    const conv = c.req.query('conv');
    const scoped = conv && conv !== MAIN_CONV ? conv : undefined;
    if (scoped !== undefined && !convs?.has(scoped)) return c.json({ error: '没有这条对话' }, 404);
    const warm = c.req.query('warm');
    if (warm) void yuan.catalogs.load(warm);
    return c.json(commandCatalog(cmdDeps, scoped));
  });
  app.post('/api/messages', async (c) => {
    const body = messageBody.safeParse(await c.req.json().catch(() => null)).data;
    if (!body) return c.json({ error: 'JSON 无效' }, 400);
    const said = messageFields.text.safeParse(body.text);
    if (!said.success) return c.json({ error: 'text 无效' }, 400);
    const text = said.data;
    const rawFiles = messageFields.files.safeParse(body.files).data;
    if (!rawFiles) return c.json({ error: '文件无效' }, 400);
    const rawFolders = messageFields.folders.safeParse(body.folders).data;
    if (!rawFolders) return c.json({ error: '文件夹无效' }, 400);
    if (!text.trim() && !rawFiles.length && !rawFolders.length) return c.json({ error: 'text 不能为空' }, 400);
    // 看板每句带一个自己生成的号，重发同一句时号不变：已经落盘的直接回原来那条，不记第二遍。
    const client = messageFields.client_id.safeParse(body.client_id);
    if (!client.success) return c.json({ error: 'client_id 无效' }, 400);
    const clientId = client.data;
    const landed = clientId === undefined ? undefined : ledger.db.prepare("SELECT id FROM inbound WHERE via='web' AND platform_msg_id=?").get(clientId) as { id: string } | undefined;
    if (landed) return c.json({ event_id: landed.id, status: 'recorded' } satisfies RecordedResponse, 202);
    if ([...text].length > MAX_TEXT_LENGTH) return c.json({ error: `text 超过 ${MAX_TEXT_LENGTH} 字` }, 413);
    const uploads = parseUploads(rawFiles);
    if ('error' in uploads) return c.json({ error: uploads.error }, uploads.status);
    const incoming = uploads.files;
    const thread = messageFields.thread_id.safeParse(body.thread_id);
    if (!thread.success) return c.json({error:'thread_id 无效'},400);
    const target = messageFields.conv.safeParse(body.conv === MAIN_CONV ? undefined : body.conv);
    if (!target.success || (target.data !== undefined && !convs?.has(target.data))) return c.json({ error: '没有这条对话' }, 404);
    const reply = messageFields.reply_to.safeParse(body.reply_to);
    if (!reply.success) return c.json({ error: 'reply_to 无效' }, 400);
    const subject = messageFields.about.safeParse(body.about);
    if (!subject.success) return c.json({ error: 'about 无效' }, 400);
    const marked = messageFields.entities.safeParse(body.entities);
    if (!marked.success) return c.json({ error: 'entities 无效' }, 400);
    const threadId = thread.data; const conv = target.data; const replyTo = reply.data; const about = subject.data; const entities = marked.data;
    // 定位到发出之间文件夹被挪走了：不带它，话照样记。
    const folders = rawFolders.flatMap((p) => realFolder(p) ?? []);
    if (!text.trim() && !incoming.length && !folders.length) return c.json({ error: '那个文件夹不在了' }, 400);
    const files = incoming.map((f) => saveInbox(dataDir, f.name, f.bytes));
    const outcome = await dispatchMessage(cmdDeps, {
      via: 'web', text, files, folders,
      ...(threadId !== undefined && { threadId }),
      ...(clientId !== undefined && { platformMsgId: clientId }),
      ...(conv !== undefined && { conv }),
      ...(replyTo !== undefined && { replyTo }),
      ...(about !== undefined && { about }),
      ...(entities?.length ? { entities } : {}),
    });
    if (!outcome.ok) return c.json({ error: outcome.error }, 400);
    convs?.changed();
    return c.json({ event_id: outcome.event_id, status: 'recorded' } satisfies RecordedResponse, 202);
  });
  app.get('/api/threads', c => c.json({threads:listThreads(ledger,archiveView(dataDir,config.agent.device_id).events)}));
  app.get('/api/messages/search', (c) => {
    const q = (c.req.query('q') ?? '').trim(); const limit = Number(c.req.query('limit') ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: 'limit 必须为 1..100' }, 400);
    const title = ledger.db.prepare('SELECT title FROM conversations WHERE id=?').pluck();
    const hits = q === '' ? [] : searchArchive(ledger, q, limit, { shown: true }).map((e) => ({ event_id: e.event_id, conv: e.conv,
      conv_title: e.conv === MAIN_CONV ? config.agent.name : (title.get(e.conv) as string | undefined) ?? '', actor: e.actor, at: e.at,
      // 「关于…：」是给元看的开头，气泡里没有。
      snippet: excerpt((e.type === 'assistant_message' ? plainReply(e.text) : e.text.slice(e.about.length)).replace(/\s+/g, ' '), q) }));
    return c.json({ hits } satisfies MessageSearchResponse);
  });
  app.get('/api/messages', (c) => {
    const conv = c.req.query('conv') ?? MAIN_CONV;
    if (conv !== MAIN_CONV && !convs?.has(conv)) return c.json({ error: '没有这条对话' }, 404);
    const archive = archiveView(dataDir, config.agent.device_id);
    // 每条对话只看自己的；主线是不带 conv 的那些。
    const all = archive.chat.get(conv) ?? [];
    /** 第一条 device_seq 不小于 seq 的下标；all 按 device_seq 排好了。 */
    const at = (seq: number) => { let lo = 0; let hi = all.length; while (lo < hi) { const mid = (lo + hi) >> 1; if ((all[mid] as ArchiveEvent).device_seq < seq) lo = mid + 1; else hi = mid; } return lo; };
    const threadId = c.req.query('thread_id');
    let messages: readonly ArchiveEvent[]; let older = false; let newer = false;
    if (threadId) messages = all.filter(e => e.thread_id === threadId);
    else {
      const num = (v: string | undefined) => v !== undefined && /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
      const limitText = c.req.query('limit'); const limit = limitText === undefined ? undefined : num(limitText);
      if (limit === null || (limit !== undefined && (limit < 1 || limit > 200))) return c.json({ error: 'limit 必须为 1..200' }, 400);
      const n = limit ?? (c.req.query('before') === undefined && c.req.query('after') === undefined && c.req.query('around') === undefined ? RECENT_MESSAGES : 50);
      const before = c.req.query('before'); const after = c.req.query('after'); const around = c.req.query('around');
      let start: number; let end: number;
      if (around !== undefined) {
        const target = archive.byId.get(around);
        if (!target) return c.json({ error: '消息不存在' }, 404);
        // 目标不在聊天栏里时落在它之后第一条看得见的；没有就取最后一条。
        const pivot = Math.min(at(target.device_seq), all.length - 1);
        start = Math.max(0, pivot - Math.floor(n / 2)); end = Math.min(all.length, start + n);
      } else if (before !== undefined) {
        const seq = num(before); if (seq === null) return c.json({ error: 'before 必须为非负整数' }, 400);
        end = at(seq); start = Math.max(0, end - n);
      } else if (after !== undefined) {
        const seq = num(after); if (seq === null) return c.json({ error: 'after 必须为非负整数' }, 400);
        start = at(seq + 1); end = Math.min(all.length, start + n);
      } else { end = all.length; start = Math.max(0, end - n); }
      messages = all.slice(start, end); older = start > 0; newer = end < all.length;
    }
    const notes: Record<string, ReplyNote[]> = {}; const tickets = new Tickets(ledger);
    const query = ledger.db.prepare('SELECT kind,ticket_ref FROM reply_notes WHERE turn_id=? ORDER BY rowid');
    for (const message of messages) if (message.type === 'assistant_message') {
      const annotations: ReplyNote[] = [];
      for (const note of query.all(message.turn_id) as { kind: string; ticket_ref: string }[]) {
        if (note.kind === 'unknown_ticket') annotations.push({ kind: 'unknown_ticket', ticket_ref: note.ticket_ref, text: '账本里没有这个单号' });
        else {
          const view = tickets.view(note.ticket_ref);
          if (view) annotations.push({ kind: 'dispatch_receipt', ticket_id: note.ticket_ref, ticket_status: view.ticket_status, status_text: view.wording.confirmed ?? view.wording.delivered ?? view.wording.recorded });
        }
      }
      if (annotations.length) notes[message.event_id] = annotations;
    }
    const running = runningTurnId(ledger, conv);
    const turnIds = [...new Set([...messages.flatMap((m) => m.type === 'assistant_message' ? [m.turn_id] : []), ...(running && !newer ? [running] : [])])];
    // 渠道标：每条回复最后实际发去的渠道（换过渠道就是换后的那个）。
    // 看板发的那句带回它自己给的号：响应丢了的那条，看板凭这个号认出已经落盘。
    const clientIdOf = ledger.db.prepare("SELECT platform_msg_id FROM inbound WHERE id=? AND via='web'").pluck();
    const shown = messages.map(m => {
      if (m.type === 'user_message') {
        const clientId = clientIdOf.get(m.event_id) as string | null | undefined;
        const attachments = inboundFiles(ledger, m.event_id);
        const lines = (attachments.length ? withoutFileLines(m.text, attachments) : m.text).split('\n');
        const isFolder = (l: string, i: number) => folderOfLine(l) !== null && (m.folder_lines === undefined || i >= lines.length - m.folder_lines);
        const folders = lines.filter(isFolder).map((l) => folderRef(folderOfLine(l) as string));
        const text = withoutAbout(lines.filter((l, i) => !isFolder(l, i)).join('\n'), m.about);
        const prefixLength = m.text.startsWith(text) ? 0 : m.text.endsWith(text) ? m.text.length - text.length : m.about ? m.text.indexOf(text) : 0;
        const entities = m.entities?.flatMap(entity => {
          const value = m.text.slice(entity.offset, entity.offset + entity.length);
          const offset = entity.offset - prefixLength;
          if (offset < 0 || text.slice(offset, offset + entity.length) !== value) return [];
          return [{ ...entity, offset }];
        });
        return { ...m, text, ...(entities && { entities }), ...(attachments.length && { attachments }), ...(folders.length && { folders }), ...(clientId && { client_id: clientId }) };
      }
      if (m.type !== 'assistant_message') return m;
      const via = sentVia(ledger, m.turn_id);
      const feedback = rating(ledger, 'reply', m.turn_id);
      const reported = reportTickets(ledger, m.inbound_ids);
      const about = reportAbout(ledger, m);
      const reactions = reactionsOf(ledger, m);
      return { ...m, ...(isVia(via) && { via }), episode_id: turnEpisode(ledger, m.turn_id), ...(feedback && { feedback }), ...(reactions.length && { reactions }), ...(reported.length && { report_tickets: reported }), ...(about.length && { report_about: about }) };
    });
    if (conv !== MAIN_CONV) {
      // 别的对话没有渠道灰字，失败只有那一句。
      const failure = convs?.failure(conv); const action = yuan.failureAction(conv);
      return c.json({ messages: shown, notes, sys: [], pending: ledger.pendingIn(conv).filter(p => !archive.answered.has(p.id)).map((p) => p.id), status: convs?.state(conv) ?? 'idle',
        older, newer, ...(failure !== undefined && { failure_text: failure }), ...(action !== undefined && { failure_action: action }), steps: stepsFor(ledger, turnIds), files: filesFor(ledger, turnIds) } satisfies MessagesResponse);
    }
    return c.json({ messages: shown, notes, sys: listSys(ledger, messages[0]?.recorded_at, newer ? messages.at(-1)?.recorded_at : undefined), pending: ledger.pending().filter(p => !archive.answered.has(p.id)).map((p) => p.id), status: yuan.status,
      older, newer,
      ...(yuan.failureText !== undefined && { failure_text: yuan.failureText }),
      ...(yuan.failureHint !== undefined && { failure_hint: yuan.failureHint }),
      ...(yuan.failureCommand !== undefined && { failure_command: yuan.failureCommand }),
      ...(yuan.failureAction() !== undefined && { failure_action: yuan.failureAction() }),
      steps: stepsFor(ledger, turnIds), files: filesFor(ledger, turnIds),
    } satisfies MessagesResponse);
  });
  app.get('/api/agent/status', (c) => {
    const conv = c.req.query('conv') ?? MAIN_CONV;
    if (conv === MAIN_CONV) return c.json(yuan.agentStatus());
    return convs?.has(conv) ? c.json(convs.status(conv)) : c.json({ error: '没有这条对话' }, 404);
  });
  app.post('/api/agent/stop', async (c) => {
    const conv = stopBody.safeParse(await c.req.json().catch(() => null)).data?.conv ?? MAIN_CONV;
    if (conv !== MAIN_CONV && !convs?.has(conv)) return c.json({ error: '没有这条对话' }, 404);
    const result = conv === MAIN_CONV ? await yuan.stop('web') : await (convs as Conversations).stop(conv);
    return c.json({ result, tasks_running: tasksRunning(ledger) } satisfies AgentStopResponse);
  });
  app.get('/api/tasks', (c) => {
    const tickets = new Tickets(ledger);
    const before = c.req.query('before'); const limit = Number(c.req.query('limit') ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return c.json({ error: 'limit 无效' }, 400);
    // 先取 cursor 再算 list：之后的事件始终能从此游标补齐；SQLite 同步执行，处于同一 tick。
    const worker_event_cursor = tickets.workerEventCursor();
    const plans = taskPanelPlans(ledger);
    const page = tickets.page({ ...(before !== undefined && { before }), limit, plans: plans.map(p => p.id) });
    const tasks = c.req.query('lean') === undefined ? page.tasks : page.tasks.map(leanTask);
    return c.json({ ...page, tasks, worker_event_cursor, plans } satisfies TasksResponse);
  });
  app.get('/api/tasks/:id', (c) => {
    const task = new Tickets(ledger).view(c.req.param('id'));
    return task ? c.json({ task }) : c.json({ error: '任务不存在' }, 404);
  });
  // 看板上取消整张清单：和别的卡一样先领 nonce，确认时核对清单还是领 nonce 时的样子。
  const planDigest = (id: string) => { const p = planView(ledger, id); return createHash('sha256').update(JSON.stringify(['plan_cancel', id, p.rev, p.status])).digest('hex'); };
  const planExists = (id: string) => ledger.db.prepare("SELECT 1 FROM plans WHERE id=? AND status<>'done'").get(id) !== undefined;
  const planSession = (c: Context): string | undefined => sameOrigin(c, port()) ? c.get('boardSession' as never) as string | undefined : undefined;
  app.post('/api/privileged/plans/:id/nonce', (c) => {
    const session = planSession(c); if (!session) return c.json({ error: '需要看板配对' }, 401);
    const id = c.req.param('id'); if (!planExists(id)) return c.json({ code: 'card_not_actionable' }, 409);
    const digest = planDigest(id);
    const nonce = issueNonce(ledger.db, { sessionId: session, kind: 'plan_cancel', id, digest });
    return c.json({ nonce, action_digest: digest });
  });
  app.post('/api/privileged/plans/:id/cancel', async (c) => {
    const session = planSession(c); if (!session) return c.json({ error: '需要看板配对' }, 401);
    const confirm = confirmBody.safeParse(await c.req.json().catch(() => null));
    if (!confirm.success) return c.json({ error: '确认方式无效' }, 400);
    const id = c.req.param('id');
    const invalid = new Error('nonce_invalid');
    let result: ReturnType<typeof cancelPlan>;
    try {
      result = ledger.db.transaction(() => {
        if (!planExists(id)) throw invalid;
        const at = new Date().toISOString();
        if (!consumeNonce(ledger.db, confirm.data.nonce, { sessionId: session, kind: 'plan_cancel', id, digest: planDigest(id) }, at)) throw invalid;
        const r = cancelPlan(ledger, new Tickets(ledger, config.report), id);
        if (!r.ok) throw invalid;
        ledger.db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(at, 'plan.cancel', session, id);
        return r;
      })();
    } catch (error) { if (error === invalid) return c.json({ code: 'nonce_invalid' }, 409); throw error; }
    if (!result.ok) return c.json({ code: 'nonce_invalid' }, 409);
    hub.publish({ type: 'plan.updated', data: result.plan });
    emitInbox(ledger, (event) => hub.publish(event));
    wakeEffects?.();
    return c.json(result.plan);
  });
  app.get('/api/worker-events', (c) => {
    const after = c.req.query('after'); const limit = c.req.query('limit') ?? '200';
    if (after === undefined || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)) ||
        !/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 500) {
      return c.json({ error: 'after 必须为非负整数，limit 必须为 1..500' }, 400);
    }
    const tickets = new Tickets(ledger);
    const ticketId = c.req.query('ticket_id'); const through = c.req.query('through');
    if (through !== undefined && (!/^\d+$/.test(through) || !Number.isSafeInteger(Number(through)))) return c.json({ error: 'through 必须为非负整数' }, 400);
    if (ticketId !== undefined) {
      if (!tickets.get(ticketId)) return c.json({ error: '任务不存在' }, 404);
      return c.json(tickets.eventsForTicket(ticketId, Number(after), Number(limit), through === undefined ? undefined : Number(through)));
    }
    return c.json(tickets.eventsAfter(Number(after), Number(limit)));
  });
  app.get('/api/meta', async (c) => {
    const look: Look | undefined = getSetting(ledger, 'agent.look');
    return c.json({ name: config.agent.name, ...(look && { look }), model_configured: yuan.chain.ready().length > 0, key_present: await yuan.keyPresent(), timezone: config.timezone, machine: platform.info } satisfies MetaResponse);
  });
  app.get('/api/stream', (c) => streamSSE(c, async (stream) => {
    const live = sessionLive(c);
    let queue = Promise.resolve();
    let finish = () => {};
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const enqueue = (write: () => Promise<unknown>) => {
      queue = queue.then(() => { if (!live()) { finish(); return; } return write(); }).then(() => {}).catch(() => { finish(); });
    };
    const lean = c.req.query('lean') !== undefined;
    const send = (e: StreamEvent) => {
      // 工人每动一下就来一条，手机不显示。
      if (lean && e.type === 'worker.event') return;
      const data = !('data' in e) ? {} : lean && e.type === 'task.updated' ? leanTask(e.data) : e.data; // 只报「变了」的事件不带 data
      enqueue(() => stream.writeSSE({ id: e.id, event: e.type, data: JSON.stringify(data) }));
    };
    const unsubscribe = hub.subscribe(send);
    const cleanup = () => { unsubscribe(); finish(); };
    stream.onAbort(cleanup); hub.disconnects.add(cleanup);
    enqueue(() => stream.write(': connected\n\n'));
    for (const event of hub.replay(c.req.header('Last-Event-ID') ?? c.req.query('last_event_id'))) send(event);
    const heartbeat = setInterval(() => { enqueue(() => stream.writeSSE({ event: 'heartbeat', data: '{}' })); }, 15000);
    try { await ended; }
    finally { clearInterval(heartbeat); unsubscribe(); hub.disconnects.delete(cleanup); }
  }));
  mount?.(app);
  // 看板首屏要的几份合成一次给：各份原样走自己的接口（会话检查一样），读不成的不带，看板自己再要。
  app.get('/api/bootstrap', async (c) => {
    // 记忆那两份的接口挂在另一个 app 上，这里直接读。
    const memory: Partial<Record<keyof BootstrapResponse, () => unknown>> = {
      forgets: () => ({ proposals: pendingForgets(ledger, dataDir, writer) }),
      receipts: () => ({ receipts: receiptViews(ledger, dataDir, 'thr-main') }),
    };
    const lean = c.req.query('lean') !== undefined;
    const paths = Object.entries({ ...bootstrapPaths(c.req.query('conv') ?? MAIN_CONV), ...(lean && { tasks: `/api/tasks?lean=1&limit=${LEAN_ENDED}` }) })
      .filter(([key]) => !lean || (LEAN_PARTS as readonly string[]).includes(key));
    const env = { ...(c.env as object), boardSession: c.get('boardSession') };
    const part = async (path: string) => { const r = await app.request(path, { headers: c.req.raw.headers }, env); return r.ok ? r.text() : undefined; };
    const parts = await Promise.all(paths.map(async ([key, path]) => {
      const local = memory[key as keyof BootstrapResponse];
      const text = local ? JSON.stringify(local()) : await part(path);
      return text === undefined ? [] : [`${JSON.stringify(key)}:${text}`];
    }));
    // 各份已经是 JSON 文本，直接拼：几百 KB 不用解析一遍再写一遍。
    return c.body(`{${parts.flat().join(',')}}`, 200, { 'Content-Type': 'application/json' });
  });
  const dist = distDir ?? fileURLToPath(new URL('../../../web/dist/', import.meta.url));
  const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
    '.mp4': 'video/mp4', '.webp': 'image/webp' };
  app.get('*', (c) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.json({ error: '接口不存在' }, 404);
    if (!existsSync(dist)) return c.text('后端已启动，前端尚未构建。');
    let path: string;
    try { path = decodeURIComponent(c.req.path); } catch { return c.text('路径无效', 400); }
    const root = realpathSync(dist);
    const candidate = resolve(root, `.${path}`);
    if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) return c.text('路径不允许', 403);
    let file = candidate;
    if (!existsSync(file) || !statSync(file).isFile()) file = resolve(root, 'index.html');
    if (!existsSync(file)) return c.text('前端入口文件不存在', 404);
    const real = realpathSync(file);
    if (!real.startsWith(`${root}${sep}`)) return c.text('路径不允许', 403);
    c.header('Content-Type', mime[extname(real)] ?? 'application/octet-stream');
    // assets 下的文件名带哈希，内容变了名字就变，可以一直缓存；入口页每次都要问一下有没有新版。
    if (real.startsWith(`${root}${sep}assets${sep}`)) c.header('Cache-Control', 'public, max-age=31536000, immutable');
    else if (real === resolve(root, 'index.html')) c.header('Cache-Control', 'no-cache');
    return sendFile(c, real);
  });
  return app;
}
