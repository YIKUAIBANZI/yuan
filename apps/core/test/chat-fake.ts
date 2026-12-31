// yuan chat 终端界面的测试台：一个只会照本子应答的假 core（真 HTTP、真事件流），接上不碰真终端的 App。
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as tick } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { TuiMainScreen, type Terminal } from '@earendil-works/pi-tui';
import type { AgentStatus, ArchiveEvent, CommandsResponse, ConversationView, InboxItem, TaskView } from '@yuan/shared';
import { get } from '../src/chat/client.ts';
import { Session } from '../src/chat/session.ts';
import { App } from '../src/chat/tui/app.ts';
import { Catalog, Completion, Prompt } from '../src/chat/tui/prompt.ts';
import { Theme } from '../src/chat/tui/theme.ts';
import { waitFor } from './helpers.ts';

export const KEY = { up: '\x1b[A', down: '\x1b[B', enter: '\r', tab: '\t', shiftTab: '\x1b[Z', esc: '\x1b', ctrlC: '\x03' };
export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const IDLE: AgentStatus = { state: 'idle', doing: null, turn_id: null, tasks_running: 0 };

const models = [{ id: 'sol', label: 'gpt-6.1-sol', efforts: ['medium'] }];
const agent = { id: 'claude', label: 'Claude Code', cwd: '/x/yuan', model: null, effort: null, models };
const row = (id: string, kind: ConversationView['kind'], title: string, o: Partial<ConversationView> = {}): ConversationView =>
  ({ id, kind, title, parent: null, pinned: kind !== 'agent', position: 0, status: 'idle', doing: null, last: null, ...o });
/** 故意打乱着给：编号得照看板左栏排出来。 */
export const CONVS: ConversationView[] = [
  row('d1', 'agent', '改滚动', { agent }),
  row('b2', 'bot', '运营', { position: 2, bot: { id: 'bot2', name: '运营' } }),
  row('s1', 'side', '配色再想想', { parent: 'b1', bot: { id: 'bot1', name: '设计' } }),
  row('main', 'main', '元'),
  row('b1', 'bot', '设计', { position: 1, bot: { id: 'bot1', name: '设计' } }),
  row('m1', 'side', '整理照片', { parent: 'main' }),
];
const PARTICIPANTS: CommandsResponse['participants'] = [
  { kind: 'bot', id: '设计', label: '设计', description: '出图', models: [] },
  { kind: 'bot', id: '运营', label: '运营', description: '发周报', models: [] },
  { kind: 'worker', id: 'codex', label: 'Codex', description: '写代码', models },
];

export const task = (id: string, title: string, o: Partial<TaskView> = {}): TaskView => ({
  id, rev: 1, title, worker: 'codex', assignment_ids: [`a-${id}`], events: [], steers: [], delegations: [], branch: null, baseline: null, report_mode: 'phase',
  ticket_status: 'running', status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, wording: { recorded: '已记下', delivered: null, confirmed: null },
  started_at: ago(3), controls: ['pause', 'switch', 'stop'], ...o,
});
export const ended = (id: string, title: string, o: Partial<TaskView> = {}): TaskView => task(id, title, {
  ticket_status: 'ended', status: 'completed', outcome: 'done', ended_at: ago(0), controls: [], wording: { recorded: '', delivered: null, confirmed: '做完了' }, ...o,
});
const context = (ticket_id: string, task_title: string) => ({ ticket_id, task_title, worker: 'codex', worktree: null, branch: null });
export const question = (ticket: string, title: string): InboxItem =>
  ({ id: 'q1', kind: 'question', ref_id: null, status: 'open', created_at: ago(1), context: context(ticket, title), body: { question: '旧接口要不要删？', guess: '删掉', options: [] } });
export const approval = (ticket: string, title: string): InboxItem => ({
  id: 'i1', kind: 'approval', ref_id: 'ap', body: null, status: 'open', created_at: ago(1), context: context(ticket, title), approvable: true,
  approval: { id: 'ap', ticket_id: ticket, action: 'push', status: 'pending', decided_at: null, detail: { action: 'push', attempted: true, request: { toolCall: { rawInput: { command: 'git push origin feat/remove-legacy-api' } } } } },
} as unknown as InboxItem);

export const said = (id: string, text: string, at: string, mine = false): ArchiveEvent =>
  ({ type: mine ? 'user_message' : 'assistant_message', event_id: id, turn_id: `t-${id}`, text, occurred_at: at }) as unknown as ArchiveEvent;

export type Posted = { path: string; body: Record<string, unknown> };
export async function fakeCore() {
  const state = {
    tasks: [] as TaskView[], inbox: [] as InboxItem[],
    messages: {} as Record<string, ArchiveEvent[]>, status: {} as Record<string, AgentStatus>,
    /** 这条路径的 POST 回 409 和这句原话。 */
    refuse: {} as Record<string, string>,
    /** 读历史先等它。 */
    hold: null as Promise<void> | null,
  };
  const posts: Posted[] = []; const reads: string[] = []; const streams = new Set<ServerResponse>(); let sent = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://core'); const path = url.pathname; const conv = url.searchParams.get('conv') ?? 'main';
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      req.on('end', () => {
        posts.push({ path, body: JSON.parse(raw) as Record<string, unknown> });
        const refused = state.refuse[path];
        if (refused !== undefined) json(409, { error: refused });
        else if (path === '/api/messages') json(202, { event_id: `ev-${++sent}`, status: 'recorded' });
        else json(200, path === '/api/privileged/nonces' ? { nonce: 'n-1' } : {});
      });
      return;
    }
    reads.push(path);
    if (path === '/api/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ok\n\n'); streams.add(res); return; }
    if (path === '/api/messages') {
      void Promise.resolve(state.hold).then(() => { json(200, { messages: state.messages[conv] ?? [], pending: [], notes: {}, status: 'idle' }); });
      return;
    }
    const bodies: Record<string, unknown> = {
      '/api/meta': { name: '元' }, '/api/tasks': { tasks: state.tasks, plans: [], worker_event_cursor: 0, more: false },
      '/api/brain': { chain: ['claude'], brains: [{ id: 'claude', label: 'Claude Code', custom: false, models: [] }, { id: 'codex', label: 'Codex', custom: false, models }] },
      '/api/conversations': { conversations: CONVS, agents: [] }, '/api/bots': { bots: [] },
      '/api/task-panel': { namespace: 'x', timezone: 'Asia/Shanghai', rev: 1, items: [], drops: [] },
      '/api/inbox': { items: state.inbox }, '/api/agent/status': state.status[conv] ?? IDLE, '/api/commands': { commands: [], participants: PARTICIPANTS },
    };
    if (path in bodies) json(200, bodies[path]); else json(404, { error: 'no such route' });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const link = { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cookie: '' };
  return {
    state, posts, reads, link,
    listening: () => streams.size > 0,
    push: (type: string, data: unknown) => { for (const res of streams) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); },
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); }),
  };
}
export type Core = Awaited<ReturnType<typeof fakeCore>>;

const plain = (line: string) => stripVTControlCharacters(line.replace(/\x1b_[^\x07]*\x07/g, '')); // eslint-disable-line no-control-regex -- 光标记号

/** 起一个终端界面连到假 core 上；停在开场、清单读好的那一刻。 */
export async function startChat(core: Core, cleanups: (() => unknown)[]) {
  const theme = new Theme('truecolor');
  const terminal = { columns: 100, rows: 60, kittyProtocolActive: false, write() {}, hideCursor() {}, showCursor() {} } as unknown as Terminal;
  const prompt = new Prompt(new TuiMainScreen(terminal), theme);
  prompt.focused = true;
  const catalog: Catalog = new Catalog(() => get<CommandsResponse>(core.link, app.session.at('/api/commands')), () => app.session.here(), id => app.session.workerName(id), []);
  prompt.setAutocompleteProvider(new Completion(catalog));
  const app: App = new App({ theme, prompt, catalog, version: '0.0.0', screen: { rows: () => 60, requestRender() {} } });
  const session = app.session = new Session(core.link, app, { pipe: false });
  cleanups.push(async () => { await session.close(); await core.close(); });
  // 记下每次换对话，好等历史摆好再看屏幕。
  const arrivals: Promise<void>[] = []; const enter = session.enter.bind(session);
  session.enter = (conv, place) => { const arriving = enter(conv, place); arrivals.push(arriving); return arriving; };
  await session.start();
  await waitFor(() => core.listening() && catalog.now.participants.length > 0);

  const lines = (width = 100) => app.render(width).map(plain);
  const screen = () => lines().join('\n');
  const key = (data: string) => { if (!app.key(data)) prompt.handleInput(data); };
  const type = async (text: string) => { for (const c of text) { key(c); await tick(); } };
  const see = (text: string) => waitFor(() => screen().includes(text), 5_000).catch(() => { throw new Error(`没看到「${text}」：\n${screen()}`); });
  /** 打一句话发出去。 */
  const submit = async (text: string) => {
    await type(text);
    await waitFor(() => !prompt.isShowingAutocomplete());
    key(KEY.enter);
  };
  /** 用 @ 换过去，等历史摆好。 */
  const go = async (n: number) => {
    await type(`@${n}`); key(KEY.enter);
    await arrivals.at(-1);
  };
  /** 等事件流里前面推的都处理完：推一件没人在意的任务，等会话记下它。 */
  let marks = 0;
  const settle = async () => {
    const id = `mark-${++marks}`;
    core.push('task.updated', ended(id, id, { accepted_at: ago(0) }));
    await waitFor(() => session.tasks.has(id));
  };
  return { app, session, prompt, lines, screen, key, type, see, submit, go, settle };
}
