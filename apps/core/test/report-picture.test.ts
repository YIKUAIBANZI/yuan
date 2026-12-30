// 汇报下面带一张图：主人不点进任务就看得到做成了什么样。
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { AssistantMessage, ChannelSendPayload, MessagesResponse, WorkerResult, WorkerStart } from '@yuan/shared';
import { acceptTicket } from '../src/ledger/accept.ts';
import { recordReport, stageReports } from '../src/ledger/reports.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { taskFileEffects } from '../src/workers/task-dir.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { fixture } from './m3-fixture.ts';
import { present, testConfig, waitFor } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

/** 只有头是真的：够读出宽高。 */
function png(path: string, width = 640, height = 400): string {
  const b = Buffer.alloc(60); b.write('\x89PNG\r\n\x1a\n', 0, 'latin1'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, b);
  return path;
}

async function rig() {
  const inputs: WorkerStart[] = []; const turns: ((r: WorkerResult) => void)[] = [];
  const f = fixture('cancel', async (i) => {
    inputs.push(i); i.onSpawn(process.pid, 'x'); i.onSession(`s${inputs.length}`); i.onEvent('init_verified', {});
    return { pid: process.pid, command: 'x', result: new Promise<WorkerResult>((r) => { turns.push(r); }), cancel: async () => {}, kill: async () => {} };
  });
  const fake = startInProcessFakeLLM();
  f.config.providers = testConfig(f.d, fake.baseUrl).providers;
  f.config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  const yuan = new Yuan({ dataDir: f.d, ledger: f.ledger, config: f.config, writer: f.writer, env: f.env, emit: () => {}, voiceModel: null, fillModel: async () => '{"ops":[]}', activityModel: async () => '{"title":null,"result":null}' });
  closers.push(async () => { await yuan.close(); await fake.close(); });
  await f.auth();
  /** 起下一张排着队的票。 */
  const start = async () => { await f.execute('start_assignment'); return present(inputs.at(-1)); };
  /** 最后起的那个工人交活。 */
  const finish = async (ticketId: string, lastMessage: string) => {
    present(turns.at(-1))({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => f.ledger.db.prepare("SELECT 1 FROM inbound WHERE source='worker' AND ticket_id=?").get(ticketId) !== undefined);
  };
  const dispatch = (name: string, extra: { repo: string } | { taskDir: string }) =>
    f.tickets.dispatch(`dispatch:${name}`, { title: name, goal: 'goal', worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [], ...extra });
  const tell = async () => {
    fake.plan.push({ text: '做完了' });
    yuan.report(Date.now()); await yuan.settled();
    const all = ((await (await f.req('/api/messages')).json()) as MessagesResponse).messages;
    return present(all.flatMap((m) => m.type === 'assistant_message' && m.report_tickets ? [m] : []).at(-1)).report_tickets ?? [];
  };
  const covers = async () => (await tell()).flatMap((t) => t.cover ? [t.cover] : []);
  const files = () => f.ledger.db.prepare('SELECT id,ticket_id,path,rel_path FROM agent_files ORDER BY rowid').all() as { id: string; ticket_id: string; path: string; rel_path: string }[];
  /** 这批汇报要往 Telegram 补发的文件。 */
  const sends = () => {
    f.ledger.db.prepare("UPDATE tickets SET origin_via='telegram'").run();
    const ids = f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").pluck().all() as string[];
    return taskFileEffects(f.ledger, ids).map((e) => (e.payload as ChannelSendPayload).files ?? []);
  };
  /** 这一轮正常收工，等收尾做完。 */
  const round = async (ticketId: string, lastMessage: string) => {
    const a = present(f.tickets.latest(ticketId));
    present(turns.at(-1))({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => f.tickets.assignment(a.id).status === 'completed' && !f.runner.settling(a.id));
  };
  /** 要求有新提交、工人两轮都没提交：催过一次以后停在核实，等主人收不收。第二轮交 lastMessage。 */
  const stuck = async (ticketId: string, lastMessage: string) => {
    f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json_array('new_commit')) WHERE id=?").run(ticketId);
    await start(); await round(ticketId, '改好了');
    await f.execute('resume'); await round(ticketId, lastMessage);
    expect(f.tickets.get(ticketId)?.status).toBe('waiting_user');
    expect(f.ledger.db.prepare("SELECT 1 FROM inbox_items WHERE id=? AND status='open'").get(`completion:${present(f.tickets.latest(ticketId)).id}`)).toBeDefined();
  };
  const messages = async () => ((await (await f.req('/api/messages')).json()) as MessagesResponse).messages.flatMap((m): AssistantMessage[] => m.type === 'assistant_message' ? [m] : []);
  /** 出一条汇报，回它在看板上的样子。 */
  const report = async () => { fake.plan.push({ text: '交了' }); yuan.report(Date.now()); await yuan.settled(); return present((await messages()).at(-1)); };
  return { f, start, finish, dispatch, covers, files, sends, round, stuck, messages, report };
}

const marked = (...paths: string[]) => `首页改好了\nYUAN_DELIVERABLES: ${JSON.stringify(paths)}`;

it('有仓库的票：临时目录里的截图拷进数据目录，汇报带着它和宽高，临时目录清掉以后还在', async () => {
  const r = await rig(); const { f } = r;
  await r.start();
  const tmp = ticketTmpPath(f.ticket.id);
  const shot = png(join(tmp, 'home.png'), 1280, 800);
  await r.finish(f.ticket.id, marked(shot));
  await waitFor(() => !existsSync(shot));
  const [file] = r.files();
  expect(file?.path).toBe(join(f.d, 'pictures', f.ticket.id, 'home.png'));
  expect(existsSync(present(file).path)).toBe(true);
  expect(await r.covers()).toEqual([{ id: file?.id, name: 'home.png', size: 60, width: 1280, height: 800 }]);
});

it('worktree 里的图照收，工人写 $TMPDIR 也认；标在两处之外的、用符号链接指出去的都不收', async () => {
  const r = await rig(); const { f } = r;
  const input = await r.start();
  const tmp = ticketTmpPath(f.ticket.id);
  const away = mkdtempSync(join(tmpdir(), 'yuan-outside-')); closers.push(() => rmSync(away, { recursive: true, force: true }));
  const outside = png(join(away, 'secret.png'));
  const linked = join(tmp, 'linked.png'); symlinkSync(outside, linked);
  png(join(input.cwd, 'shots', 'inside.png')); png(join(tmp, 'env.png'));
  await r.finish(f.ticket.id, marked(outside, linked, 'shots/inside.png', '$TMPDIR/env.png'));
  expect(r.files().map((x) => x.rel_path)).toEqual([join('shots', 'inside.png'), 'env.png']);
  expect((await r.covers()).map((c) => c.name)).toEqual(['inside.png']);
});

it('没仓库的票：挂工人标在第一个的那张图', async () => {
  const r = await rig(); const { f } = r;
  f.ledger.db.prepare("UPDATE effects SET status='done'").run();
  const dir = join(f.d, 'task'); mkdirSync(dir);
  const t = r.dispatch('poster', { taskDir: dir });
  await r.start();
  png(join(dir, 'a.png')); png(join(dir, 'z-final.png'), 300, 200);
  await r.finish(t.id, marked('z-final.png', 'a.png'));
  expect(await r.covers()).toEqual([expect.objectContaining({ name: 'z-final.png', width: 300, height: 200 })]);
});

it('没有图就没有 cover', async () => {
  const r = await rig(); const { f } = r;
  await r.start();
  await r.finish(f.ticket.id, '接口改好了');
  expect(await r.covers()).toEqual([]);
  expect(r.sends()).toEqual([]);
});

it('图归档了就不挂也不补发', async () => {
  const r = await rig(); const { f } = r;
  await r.start();
  await r.finish(f.ticket.id, marked(png(join(ticketTmpPath(f.ticket.id), 'home.png'))));
  const id = present(r.files()[0]).id;
  expect((await r.covers()).map((c) => c.id)).toEqual([id]);
  f.ledger.db.prepare('UPDATE agent_files SET archived_at=?').run(new Date().toISOString());
  expect(await r.covers()).toEqual([]);
  expect(r.sends()).toEqual([]);
});

it('两张有图的票合在一条汇报里：只挂一张，Telegram 也只发这一张', async () => {
  const r = await rig(); const { f } = r;
  const second = r.dispatch('second', { repo: f.repo });
  await r.start();
  await r.finish(f.ticket.id, marked(png(join(ticketTmpPath(f.ticket.id), 'one.png')), png(join(ticketTmpPath(f.ticket.id), 'more.png'))));
  await r.start();
  closers.push(() => rmSync(ticketTmpPath(second.id), { recursive: true, force: true }));
  await r.finish(second.id, marked(png(join(ticketTmpPath(second.id), 'two.png'))));
  expect((await r.covers()).map((c) => c.name)).toEqual(['one.png']);
  expect(r.sends()).toEqual([[join(f.d, 'pictures', f.ticket.id, 'one.png')]]);
});

/** 开工前先放好截图：临时目录要照 runner 的要求只有自己能进。 */
const shot = (ticketId: string, name: string) => { mkdirSync(ticketTmpPath(ticketId), { recursive: true, mode: 0o700 }); return png(join(ticketTmpPath(ticketId), name)); };

it('交了活、停在核实：汇报带着图算交成果，不当中途进展；收下以后照旧在', async () => {
  const r = await rig(); const { f } = r;
  await r.stuck(f.ticket.id, marked(shot(f.ticket.id, 'home.png')));
  const said = await r.report();
  const cover = expect.objectContaining({ name: 'home.png', width: 640, height: 400 });
  expect(said.report_tickets).toEqual([{ id: f.ticket.id, title: 'task', state: 'doubt', cover }]);
  expect(said.report_about).toBeUndefined();
  f.ledger.db.transaction(() => expect(acceptTicket(f.ledger, f.ticket.id, 'test', new Date().toISOString())).toBe(true))();
  const after = present((await r.messages()).find((m) => m.event_id === said.event_id));
  expect(after.report_tickets).toEqual([{ id: f.ticket.id, title: 'task', state: 'accepted', cover }]);
  expect(after.report_about).toBeUndefined();
});

it('停在核实后又让工人改一轮：旧那条退回在等主人、不带图，新的一轮带新图', async () => {
  const r = await rig(); const { f } = r;
  await r.stuck(f.ticket.id, marked(shot(f.ticket.id, 'old.png')));
  const old = await r.report();
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '首页再改改', source: 'router', op: 'again' });
  await f.execute('send_steer'); await f.execute('resume');
  const again = async () => present((await r.messages()).find((m) => m.event_id === old.event_id));
  expect((await again()).report_tickets).toBeUndefined();
  expect((await again()).report_about).toEqual([{ id: f.ticket.id, kind: 'waiting' }]);
  await r.round(f.ticket.id, marked(shot(f.ticket.id, 'new.png')));
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  const fresh = await r.report();
  expect(fresh.event_id).not.toBe(old.event_id);
  expect(fresh.report_tickets).toEqual([expect.objectContaining({ state: 'doubt', cover: expect.objectContaining({ name: 'new.png' }) })]);
  expect((await again()).report_tickets).toBeUndefined();
});

it('停在核实时 Telegram 也收到那张图，一条汇报只一张；同一轮最后算做完再报，不重发', async () => {
  const r = await rig(); const { f } = r;
  const second = r.dispatch('second', { repo: f.repo });
  closers.push(() => rmSync(ticketTmpPath(second.id), { recursive: true, force: true }));
  f.ledger.db.prepare("UPDATE tickets SET origin_via='telegram'").run();
  await r.stuck(f.ticket.id, marked(shot(f.ticket.id, 'one.png')));
  await r.stuck(second.id, marked(shot(second.id, 'two.png')));
  stageReports(f.ledger, Date.now());
  const push = () => {
    const ids = f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").pluck().all() as string[];
    f.ledger.enqueue(taskFileEffects(f.ledger, ids));
    return (f.ledger.db.prepare("SELECT payload FROM effects WHERE kind='channel_send'").pluck().all() as string[]).flatMap((p) => (JSON.parse(p) as ChannelSendPayload).files ?? []);
  };
  const one = [join(f.d, 'pictures', f.ticket.id, 'one.png')];
  expect(push()).toEqual(one);
  // 同一轮的结果后来记成做完（批的动作执行完之类），又报一次。
  f.tickets.setState(f.ticket.id, 'ended', 'done');
  recordReport(f.ledger, `ticket:${f.ticket.id}:${present(f.tickets.latest(f.ticket.id)).id}:ended:done`, f.ticket.id, 'done');
  stageReports(f.ledger, Date.now());
  const last = f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report' ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
  expect(taskFileEffects(f.ledger, [last]).map((e) => (e.payload as ChannelSendPayload).files)).toEqual([one]);
  expect(push()).toEqual(one);
});
