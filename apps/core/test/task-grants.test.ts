// 任务内临时授权：申请 → 批准前拦着 → 批准后只对这一项、这一张票放开 → 任务结束就收回；全程同一张票同一个会话。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem, Steer, TaskGrantDetail, WorkerStart } from '@yuan/shared';
import { listInbox } from '../src/ledger/inbox.ts';
import { decideApproval } from '../src/ledger/approval-decide.ts';
import { acceptanceWaitReason } from '../src/ledger/accept.ts';
import { liveGrants } from '../src/ledger/task-grants.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { checkAccess } from '../src/workers/access.ts';
import { ownerWords } from '../src/verify/test-edits.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

vi.setConfig({ testTimeout: 60000 });
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function rig() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-grant-'))); dirs.push(dir);
  const script = join(dir, 'turns'); writeFileSync(script, '');
  const starts: (WorkerStart & { allowRead: unknown[] })[] = [];
  const f = fixture(`turns:${script}`, (input, adapter) => {
    starts.push({ ...input, allowRead: structuredClone((input.sandbox as { filesystem: { allowRead: unknown[] } } | undefined)?.filesystem.allowRead ?? []) });
    return adapter.start(input);
  });
  const home = realpathSync(f.d);
  const space = join(home, 'workspace', '原型'); mkdirSync(space, { recursive: true });
  const file = (name: string, text = 'x') => { const p = join(space, name); writeFileSync(p, text); return p; };
  /** 工人接下来几轮分别以什么话结束。 */
  const says = (...turns: string[]) => writeFileSync(script, turns.map((t) => JSON.stringify(t)).join('\n'));
  const want = (ask: object) => `先做到这里\nYUAN_ACCESS: ${JSON.stringify({ scope: 'ticket', why: '照着它改启动页', ...ask })}`;
  const ask = async (name: string, rawInput: object, i = starts.length - 1) => (await present(starts[i]).onPermission({ toolCall: { name, rawInput } }, true)).allow;
  const settled = () => waitFor(() => ['completed', 'failed'].includes(f.latest().status), 20000);
  const begin = async () => { await f.execute('start_assignment'); await settled(); };
  /** 批、拒、退回之后都走这条：转交、续跑，再等这一轮起来。 */
  const goOn = async () => { const n = starts.length; await f.execute('send_steer'); await f.execute('resume'); await waitFor(() => starts.length === n + 1 && f.latest().status !== 'starting', 20000); };
  const cards = () => listInbox(f.ledger).filter((i) => i.approval?.action === 'task_grant');
  const card = () => present(cards()[0]) as InboxItem & { approval: { id: string; detail: TaskGrantDetail } };
  const steers = () => f.ledger.db.prepare('SELECT * FROM steers ORDER BY rowid').all() as Steer[];
  const prompts = () => f.rows().filter((r) => r.method === 'session/prompt').map((r) => JSON.stringify(r));
  return { f, dir, home, space, file, says, want, ask, starts, begin, settled, goOn, cards, card, steers, prompts };
}

it.skipIf(!platform.info.can.sandbox)('只读一个文件：批之前读不到，批了只对这个文件和这张票放开，同一个会话接着做，任务一结束就收回', async () => {
  const r = rig(); const { f } = r;
  const target = r.file('splash-prototype.html', '<p>原型</p>'); const beside = r.file('旁边.html');
  r.says(r.want({ can: 'read', path: '~/workspace/原型/splash-prototype.html' }));
  await r.begin();
  // 沙盒档里借登录用不上，不列给工人。
  expect(r.prompts()[0]).not.toContain('Claude Code 登录');

  expect(present(r.starts[0]).allowRead).not.toContain(target);
  expect(await r.ask('Read', { file_path: target })).toBe(false);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(acceptanceWaitReason(f.ledger, present(f.tickets.get(f.ticket.id)))).toContain('这一单的临时权限');
  expect(r.cards()).toHaveLength(1);
  expect(r.card()).toMatchObject({ approvable: true, context: { task_title: 'task' }, approval: { detail: { grant: { can: 'read', path: target }, scope: 'ticket', why: '照着它改启动页' } } });
  const before = { asg: f.latest(), cwd: f.tickets.session(f.latest().session_id).cwd, external: f.tickets.session(f.latest().session_id).external_id };

  expect(decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses')).toEqual({ ok: true, ticketId: f.ticket.id });
  await r.goOn();
  // 原单原会话原 worktree，没有新票。
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(1);
  expect(f.latest().session_id).toBe(before.asg.session_id);
  expect(present(r.starts[1])).toMatchObject({ externalId: before.external, cwd: before.cwd });
  expect(f.rows().filter((row) => row.method === 'session/new')).toHaveLength(1);
  expect(r.prompts()[1]).toContain(`只读 ${target}`);

  expect(present(r.starts[1]).allowRead.filter((p) => String(p).includes('原型'))).toEqual([target]);
  expect((present(r.starts[1]).sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite.join()).not.toContain('原型');
  expect(await r.ask('Read', { file_path: target })).toBe(true);
  expect(await r.ask('Grep', { pattern: 'x', path: target })).toBe(true);
  for (const p of [beside, r.space, join(r.space, '..', 'inbox')]) expect(await r.ask('Read', { file_path: p }), p).toBe(false);
  for (const name of ['Write', 'Edit']) expect(await r.ask(name, { file_path: target, content: 'y' }), name).toBe(false);

  // 批过以后被换成软链：指到哪里都不放。
  renameSync(target, join(r.space, '搬走.html')); symlinkSync(beside, target);
  expect(await r.ask('Read', { file_path: target })).toBe(false);
  rmSync(target); writeFileSync(target, 'x');
  expect(await r.ask('Read', { file_path: target })).toBe(true);

  // 另一张票照旧读不到。
  const other = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  expect(liveGrants(f.ledger, other.id, present(f.tickets.latest(other.id)).id)).toEqual([]);
  await f.execute('start_assignment');
  await waitFor(() => r.starts.length === 3, 20000);
  expect(present(r.starts[2]).allowRead).not.toContain(target);
  expect(await r.ask('Read', { file_path: target }, 2)).toBe(false);

  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  expect(await r.ask('Read', { file_path: target }, 1)).toBe(false);
  // 重新打开也不复活。
  f.ledger.db.prepare("UPDATE tickets SET status='running',outcome=NULL WHERE id=?").run(f.ticket.id);
  expect(await r.ask('Read', { file_path: target }, 1)).toBe(false);
  expect(f.ledger.db.prepare('SELECT revoked_at FROM task_grants').pluck().get()).toEqual(expect.any(String));
});

it.skipIf(!platform.info.can.sandbox).each(['done', 'end', 'failed', 'cancelled'] as const)('任务以 %s 结束：授权收回，还挂着的申请卡一起收掉', async (outcome) => {
  const r = rig(); const { f } = r;
  r.says(r.want({ can: 'read', path: r.file('a.html') }), r.want({ can: 'read', path: r.file('b.html') }));
  await r.begin();
  decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses');
  await r.goOn(); await r.settled();
  expect(r.cards()).toHaveLength(1);
  expect(liveGrants(f.ledger, f.ticket.id, f.latest().id)).toHaveLength(1);
  const pending = r.card().approval.id;
  if (outcome === 'cancelled') f.tickets.cancel('stop', f.ticket.id); else f.tickets.setState(f.ticket.id, 'ended', outcome);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome });
  expect(liveGrants(f.ledger, f.ticket.id, f.latest().id)).toEqual([]);
  expect(r.cards()).toEqual([]);
  expect(decideApproval(f.ledger, pending, 'approve', 'ses').ok).toBe(false);
});

it.skipIf(!platform.info.can.sandbox)('仅一次：批了以后接着做的那一轮能用，再往后一轮就没了', async () => {
  const r = rig(); const { f } = r; const target = r.file('a.html');
  r.says(r.want({ can: 'read', path: target, scope: 'once' }));
  await r.begin();
  decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses');
  await r.goOn();
  await waitFor(() => f.latest().status === 'running', 20000);
  expect(await r.ask('Read', { file_path: target })).toBe(true);
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '再看看', source: 'card', op: 'more' });
  await r.goOn();
  expect(present(r.starts[2]).allowRead).not.toContain(target);
  expect(await r.ask('Read', { file_path: target })).toBe(false);
});

it.skipIf(!platform.info.can.sandbox)('批了以后、开工之前被换成软链：不进沙盒，工人也被告知没放开', async () => {
  const r = rig(); const { f } = r; const target = r.file('a.html'); const secret = r.file('.env', 'A=1');
  r.says(r.want({ can: 'read', path: target }));
  await r.begin();
  decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses');
  rmSync(target); symlinkSync(secret, target);
  await r.goOn();
  expect(present(r.starts[1]).allowRead.filter((p) => String(p).includes('原型'))).toEqual([]);
  expect(await r.ask('Read', { file_path: target })).toBe(false);
  expect(r.prompts()[1]).toContain('它现在变了，没放开');
});

it.skipIf(!platform.info.can.sandbox)('拒绝：原因转给工人，原单接着做，再要同一项自动退回；这几句不算主人的原话', async () => {
  const r = rig(); const { f } = r; const target = r.file('a.html');
  r.says(r.want({ can: 'read', path: target }), r.want({ can: 'read', path: target }), '没有它也做完了');
  await r.begin(); await f.auth();
  const id = r.card().approval.id;
  const { nonce } = await (await f.req('/api/privileged/nonces', { card_kind: 'approval_reject', card_id: id })).json() as { nonce: string };
  expect((await f.req(`/api/privileged/approvals/${id}/reject`, { nonce, confirm_method: 'session_nonce', reason: '这版原型作废了' })).status).toBe(200);
  expect(r.steers().at(-1)?.text).toMatch(/主人没批「只读一个文件.*a\.html.*理由：这版原型作废了/);
  await r.goOn(); await r.settled();
  expect(r.prompts()[1]).toContain('这版原型作废了');
  // 第二次要同一项：不出卡，直接退回。
  expect(r.cards()).toEqual([]);
  expect(r.steers().at(-1)?.text).toContain('主人已经拒绝过这一项');
  await r.goOn(); await r.settled();
  expect(await r.ask('Read', { file_path: target })).toBe(false);
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM task_grants').pluck().get()).toBe(0);
  expect(ownerWords(f.ledger, f.ticket.id)).not.toContain('原型');
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(1);
});

it('要的是不能放的：不打扰主人，把原因退给工人接着做；一直要不对就按结束收尾', async () => {
  const r = rig(); const { f } = r;
  const push = r.want({ can: 'push', path: '/x' });
  r.says(push, push, push, push);
  await r.begin();
  for (let i = 0; i < 3; i++) {
    expect(r.cards()).toEqual([]);
    expect(r.steers()).toHaveLength(i + 1);
    expect(r.steers().at(-1)?.text).toContain('推送代码');
    await r.goOn(); await r.settled();
  }
  expect(r.steers()).toHaveLength(3);
  expect(f.tickets.get(f.ticket.id)?.status).not.toBe('running');
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
});

describe('借主人的 Claude Code 登录（开放档）', () => {
  const openRig = () => { const r = rig(); r.f.workers.sandbox = false; return r; };
  const login = { can: 'login', app: 'claude' };
  const env = (r: ReturnType<typeof rig>, i: number) => present(r.starts[i]).env?.YUAN_FLOOR_LOGIN;

  it('申请出卡、票停下；批了同一张票同一个会话接着做并放开，任务结束收回', async () => {
    const r = openRig(); const { f } = r;
    r.says(r.want(login));
    await r.begin();
    expect(r.prompts()[0]).toContain('在命令里用主人的 Claude Code 登录');
    expect(env(r, 0)).toBeUndefined();
    expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
    expect(r.cards()).toHaveLength(1);
    expect(r.card()).toMatchObject({ approvable: true, approval: { detail: { grant: login, targets: ['Claude Code'], text: '在命令里用你的登录：Claude Code（本单全程）' } } });
    const session = f.latest().session_id;
    const external = f.tickets.session(session).external_id;

    decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses');
    await r.goOn();
    expect(env(r, 1)).toBe('claude');
    expect(r.prompts()[1]).toContain('命令里能用主人的 Claude Code 登录');
    expect(f.latest().session_id).toBe(session);
    expect(present(r.starts[1]).externalId).toBe(external);
    expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(1);

    f.tickets.setState(f.ticket.id, 'ended', 'done');
    expect(liveGrants(f.ledger, f.ticket.id, f.latest().id)).toEqual([]);
  });

  it('仅一次：只有接下来那一轮放开', async () => {
    const r = openRig(); const { f } = r;
    r.says(r.want({ ...login, scope: 'once' }));
    await r.begin();
    decideApproval(f.ledger, r.card().approval.id, 'approve', 'ses');
    await r.goOn();
    expect(env(r, 1)).toBe('claude');
    await waitFor(() => f.latest().status === 'running', 20000);
    requestSteer(f.ledger, { ticketId: f.ticket.id, text: '再看看', source: 'card', op: 'more' });
    await r.goOn();
    expect(env(r, 2)).toBeUndefined();
  });

  it('拒绝：原单接着做，不放开，工人被告知没批', async () => {
    const r = openRig(); const { f } = r;
    r.says(r.want(login), '没有登录，拿不到那句话，什么都没改');
    f.ledger.db.prepare(`UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('["new_commit","clean_tree"]'))`).run();
    await r.begin();
    decideApproval(f.ledger, r.card().approval.id, 'reject', 'ses');
    await r.goOn();
    expect(env(r, 1)).toBeUndefined();
    expect(r.prompts()[1]).toContain('主人没批「在命令里用你的登录');
    // 没批、也什么都没改：停下等主人，不再催它跑一轮。
    await r.settled();
    await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'waiting_user', 20000);
    expect(f.ledger.db.prepare("SELECT 1 FROM worker_events WHERE kind='nudge'").all()).toEqual([]);
  });
});

it('没挑型号的 Claude Code 工人续跑沿用会话开头那轮的型号，中途报过别的也不跟着走；模型页挑了就用挑的', async () => {
  const r = rig(); const { f } = r;
  // 每一轮都停在执行中，补一句就打断、续跑。
  r.says();
  const running = () => waitFor(() => f.latest().status === 'running', 20000);
  await f.execute('start_assignment'); await running();
  const more = async () => { requestSteer(f.ledger, { ticketId: f.ticket.id, text: '再看看', source: 'card', op: `more-${r.starts.length}` }); await r.goOn(); await running(); };
  expect(present(r.starts[0]).model).toBeNull();
  await more();
  expect(present(r.starts[1]).model).toBe('fake-default');
  // 让第二轮在账本里报成别的型号（真实里是被全局设置切走过）。
  f.ledger.db.prepare("UPDATE worker_events SET payload=json_set(payload,'$.model','switched-model') WHERE id=(SELECT MAX(id) FROM worker_events WHERE kind='init_verified')").run();
  await more();
  expect(present(r.starts[2]).model).toBe('fake-default');
  f.ledger.db.prepare("INSERT INTO brain_picks(brain,model,effort,updated_at) VALUES('claude','picked-model',NULL,'now')").run();
  await more();
  expect(present(r.starts[3]).model).toBe('picked-model');
});

describe('哪些能拿去问主人', () => {
  function checker(tier: 'sandbox' | 'open' = 'sandbox') {
    const r = rig();
    const catalog = [['browser', 'browser_navigate', null], ['computer', 'click', null], ['notes', 'create_note', null], ['notes', 'send_message', 'external_send'], ['shop', 'create_order', 'spend']]
      .map(([server, name, gate]) => ({ server, name, gate, description: '', inputSchema: {} })) as Parameters<typeof checkAccess>[2]['catalog'];
    const check = (ask: object | string) => checkAccess(r.f.ledger, typeof ask === 'string' ? ask : JSON.stringify({ scope: 'ticket', why: '要用', ...ask }),
      { ticketId: r.f.ticket.id, assignmentId: r.f.latest().id, home: r.f.d, dataDir: r.f.d, tier, allow: ['shop'], catalog });
    return { ...r, check, read: (path: string) => check({ can: 'read', path }) };
  }

  it('逃逸路径和太大的范围：不成卡', () => {
    const { read, space, file, home, dir } = checker();
    const ok = file('a.html');
    expect(read(ok)).toMatchObject({ grant: { can: 'read', path: ok } });
    expect(read(`${space}/../原型/a.html`)).toContain('..');
    for (const p of [`${space}/*.html`, `${space}/a.htm?`]) expect(read(p), p).toContain('通配符');
    expect(read('a.html')).toContain('绝对路径');
    expect(read(`${space}/没有.html`)).toContain('没有这个文件');
    for (const p of ['/', '~/', home, join(home, '..')]) expect(typeof read(p), p).toBe('string');
    expect(read(join(home, 'ledger.db'))).toContain('元自己的数据');

    // 软链按真身判：指到密钥、元自己的数据，都不给；指到普通文件，卡上写的是真身。
    file('.env', 'A=1'); const link = (to: string, name: string) => { symlinkSync(to, join(space, name)); return join(space, name); };
    expect(read(link(join(space, '.env'), '看着没事.txt'))).toContain('密钥');
    expect(read(link(join(home, 'ledger.db'), '账本.txt'))).toContain('元自己的数据');
    writeFileSync(join(dir, '真身.txt'), 'x');
    expect(read(link(join(dir, '真身.txt'), '别名.txt'))).toMatchObject({ grant: { path: join(dir, '真身.txt') } });
  });

  it('密钥和凭据：按名字、按目录、按内容都认', () => {
    const { read, space, file } = checker();
    for (const name of ['.env', '.env.local', 'prod.env', 'id_ed25519', 'server.pem', 'credentials.json', 'kaggle.json', 'api_token.txt', '.netrc']) expect(read(file(name)), name).toContain('密钥');
    mkdirSync(join(space, '.ssh')); expect(read(file('.ssh/config'))).toContain('密钥');
    expect(read(file('备份', `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\n假的`))).toContain('密钥');
    // 名字里只是带着这些字的普通文件不误伤。
    for (const name of ['tokenizer.ts', 'secretary.md', 'environment.md']) expect(read(file(name)), name).toMatchObject({ grant: { can: 'read' } });
  });

  it('目录：干净的整个给；夹着密钥、有软链通到外面的不给', () => {
    const { check, space, dir, file } = checker(); const sub = join(space, '素材'); mkdirSync(sub);
    const ask = () => check({ can: 'read', path: sub });
    file('素材/a.png'); expect(ask()).toMatchObject({ grant: { can: 'read', path: sub, dir: true } });
    symlinkSync(dir, join(sub, '外面')); expect(ask()).toContain('软链'); rmSync(join(sub, '外面'));
    file('素材/.env'); expect(ask()).toContain('密钥');
  });

  it('地板动作一个都打包不进来', () => {
    const { check, file } = checker();
    for (const can of ['push', 'merge', 'publish', 'deploy', 'spend', 'external_send', 'credentials', 'delete_outside', 'write', 'install_software']) expect(check({ can, path: file('a.html') }), can).toContain('单独点头');
    expect(check({ can: 'tool', tool: 'notes.send_message' })).toContain('往外发或花钱');
    expect(check({ can: 'tool', tool: 'computer.click' })).toContain('限定不了范围');
    expect(check({ can: 'tool', tool: 'browser', site: 'kaggle.com', files: [file('.env')] })).toContain('密钥');
    expect(check({ can: 'read', path: file('a.html'), scope: 'forever' })).toContain('格式不对');
    expect(check('不是 JSON')).toContain('JSON');
  });

  it('外部工具：要点名到一个工具，浏览器要带精确网站', () => {
    const { check, file } = checker(); const csv = file('submission.csv');
    expect(check({ can: 'tool', tool: 'notes.create_note' })).toMatchObject({ grant: { can: 'tool', tool: 'notes.create_note' } });
    expect(check({ can: 'tool', tool: 'notes' })).toContain('服务名.工具名');
    expect(check({ can: 'tool', tool: 'shop.create_order' })).toContain('花钱');
    expect(check({ can: 'tool', tool: 'browser', site: 'Kaggle.com', files: [csv] })).toMatchObject({ grant: { can: 'tool', tool: 'browser', site: 'kaggle.com', files: [csv] } });
    for (const site of [undefined, '*', '*.kaggle.com', 'https://kaggle.com', 'kaggle.com/c/x', 'com', '127.0.0.1', 'localhost']) expect(check({ can: 'tool', tool: 'browser', site }), String(site)).toContain('精确的网站');
  });

  it('借登录只有 Claude Code 这一项，沙盒档批了也用不上', () => {
    const open = checker('open');
    expect(open.check({ can: 'login', app: 'claude' })).toMatchObject({ grant: { can: 'login', app: 'claude' } });
    for (const app of ['gh', 'yuan', undefined]) expect(open.check({ can: 'login', app }), String(app)).toContain('app 只能是 claude');
    expect(checker().check({ can: 'login', app: 'claude' })).toContain('用不上');
  });

  it('开放档读文件本来就不限，不用问', () => {
    const { read, file } = checker('open');
    expect(read(file('a.html'))).toContain('不受限');
  });
});

it.skipIf(!platform.info.can.sandbox).each(['批准', '拒绝', '主人补一句'] as const)('%s以后、工人重新起来之前：不跟主人说卡住了', async (how) => {
  const r = rig(); const { f } = r;
  r.says(r.want({ can: 'read', path: r.file('a.html') }));
  await r.begin();
  const reports = () => { stageReports(f.ledger, Date.now()); return f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report'").pluck().all().join(); };
  expect(reports()).toContain('可以批准或拒绝');
  if (how === '主人补一句') requestSteer(f.ledger, { ticketId: f.ticket.id, text: '先做别的', source: 'card', op: 'more' });
  else decideApproval(f.ledger, r.card().approval.id, how === '批准' ? 'approve' : 'reject', 'ses');
  reports();
  await f.execute('send_steer');
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(reports()).not.toContain('卡住了');
});

it.skipIf(!platform.info.can.sandbox)('同样的申请再来一次不出第二张卡；卡片原文进得了账本也读得回来', async () => {
  const r = rig(); const { f } = r;
  const line = r.want({ can: 'read', path: r.file('a.html') });
  r.says(line, line);
  await r.begin();
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '还缺什么', source: 'card', op: 'more' });
  await r.goOn(); await r.settled();
  expect(r.cards()).toHaveLength(1);
  expect(r.card().approval.detail.text).toBe(`只读一个文件：${join(r.space, 'a.html')}（本单全程）`);
  expect(readFileSync(join(r.space, 'a.html'), 'utf8')).toBe('x');
});
