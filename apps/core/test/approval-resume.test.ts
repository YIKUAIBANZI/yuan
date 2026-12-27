// 外部工具的审批：出卡 → 轮次结束等主人 → 批了在原单接着做；批的只管这一次、这张票、这个网站、这些文件。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Steer } from '@yuan/shared';
import { stageUploads } from '../src/agent/mcp-browser.ts';
import type { McpHub } from '../src/agent/mcp.ts';
import { decideApproval } from '../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { cleanupOrphanTmp } from '../src/workers/tmp-cleanup.ts';
import { uploadsDir } from '../src/workers/sandbox.ts';
import { EXTERNAL_TOOL_ACTION, externalToolExecutor } from '../src/workers/worker-tools.ts';
import { browserRig, rules } from './browser-rig.ts';
import { present, waitFor } from './helpers.ts';
import { fixture } from './m3-fixture.ts';

vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { clearApprovalExecutors(); for (const c of cleanups.splice(0).reverse()) await c(); });

type Call = [string, Record<string, unknown>?];
const KAGGLE = 'https://www.kaggle.com/code';
const open: Call = ['browser_navigate', { url: KAGGLE }];
const look: Call = ['browser_snapshot'];
const upload = (...paths: string[]): Call => ['browser_file_upload', { paths }];
const send: Call = ['browser_click', { target: 'e4', element: '发送' }];

async function rig() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-resume-'))); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'turns'); writeFileSync(script, '');
  let round = 0;
  const f = fixture(`turns:${script}`, (input, adapter) => { round++; return adapter.start(input); }, { externalTools: (): McpHub => browser.hub });
  const browser = await browserRig(rules([]), true, undefined, { stage: (paths, id) => stageUploads(f.d, paths, id) });
  cleanups.push(() => browser.hub.close());
  registerApprovalExecutor(EXTERNAL_TOOL_ACTION, externalToolExecutor(() => browser.hub));
  const give = (ticketId: string) => f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.tools',json('[\"browser\"]')) WHERE id=?").run(ticketId);
  give(f.ticket.id);
  // 像真的 Playwright：只读得到 core 给它备好的地方，工人目录里的文件一律越界。
  writeFileSync(join(browser.dataDir, 'allowed-root'), uploadsDir(f.d, f.ticket.id));
  const fake = (name: string, on: boolean) => { const p = join(browser.dataDir, name); if (on) writeFileSync(p, ''); else rmSync(p, { force: true }); };
  const space = join(realpathSync(f.d), 'workspace', 'ntl'); mkdirSync(space, { recursive: true });
  const file = (name: string, text = '{"cells":[]}') => { const p = join(space, name); writeFileSync(p, text); return p; };
  /** 工人接下来几轮分别调什么、说什么。 */
  const turns = (...list: Call[][]) => writeFileSync(script, list.map((calls) => JSON.stringify({ calls: calls.map(([n, a]) => [`browser__${n}`, a ?? {}]), say: '这一轮先到这里' })).join('\n'));
  const settled = async (n: number) => { await waitFor(() => round === n && ['completed', 'failed'].includes(f.latest().status), 20000); };
  const begin = async () => { await f.execute('start_assignment'); await settled(1); };
  const resume = async () => { const n = round + 1; await f.execute('send_steer'); await f.execute('resume'); await settled(n); };
  const cards = () => f.ledger.db.prepare("SELECT * FROM approvals WHERE action='worker_permission' ORDER BY rowid").all() as { id: string; ticket_id: string; status: string; detail: string; exec_result: string | null; executed_at: string | null }[];
  const card = (i = 0) => { const c = present(cards()[i]); return { ...c, detail: JSON.parse(c.detail) as { text: string; site?: string; files?: { path: string; copy: string }[] }, result: c.exec_result === null ? null : JSON.parse(c.exec_result) as Record<string, unknown> }; };
  const approve = async (i = 0) => { expect(decideApproval(f.ledger, card(i).id, 'approve', 'ses')).toEqual({ ok: true, ticketId: f.ticket.id }); return f.execute('execute_approval'); };
  const uploads = () => browser.calls().filter((c) => c.tool === 'browser_file_upload');
  const told = () => (f.rows() as { kind?: string; texts?: string[] }[]).filter((r) => r.kind === 'tool_results').map((r) => r.texts ?? []);
  const prompts = () => f.rows().filter((r) => r.method === 'session/prompt').map((r) => (r.params as { prompt: { text?: string }[] }).prompt.map((p) => p.text ?? '').join(''));
  const steers = () => f.ledger.db.prepare('SELECT * FROM steers ORDER BY rowid').all() as Steer[];
  const status = () => f.tickets.get(f.ticket.id);
  const shown = () => listInbox(f.ledger).filter((i) => i.kind === 'approval');
  return { f, browser, give, fake, space, file, turns, begin, resume, settled, cards, card, approve, uploads, told, prompts, steers, status, shown, rounds: () => round };
}

it('上传要批：轮次结束停在等主人；批了由元传出卡时备好的那份，原单原会话自动接着做，拿得到结果，不再出卡', async () => {
  const r = await rig(); const { f } = r; const nb = r.file('ntl-e3-grouping.ipynb', 'v1');
  r.turns([open, upload(nb)], [look]);
  await r.begin();
  expect(r.status()?.status).toBe('waiting_user');
  expect(r.told()[0]?.[1]).toContain('这一步要主人点头');
  expect(r.uploads()).toEqual([]);
  expect(r.shown()).toMatchObject([{ approvable: true, ref_id: r.card().id }]);
  expect(r.card().detail).toMatchObject({ text: `往 www.kaggle.com 上传 ${nb}`, site: 'www.kaggle.com', files: [{ path: nb }] });
  const session = f.latest().session_id;

  await r.approve();
  const put = r.uploads()[0]?.args.paths as string[];
  expect(put).toHaveLength(1); expect(basename(present(put[0]))).toBe('ntl-e3-grouping.ipynb'); expect(readFileSync(present(put[0]), 'utf8')).toBe('v1');
  expect(r.card()).toMatchObject({ status: 'approved', executed_at: expect.any(String), result: { ok: true } });
  // 没有替工人把任务收掉：后面的步骤还没做。
  expect(r.status()?.status).not.toBe('ended');

  await r.resume();
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(1);
  expect(f.latest().session_id).toBe(session);
  expect(f.rows().filter((x) => x.method === 'session/new')).toHaveLength(1);
  expect(r.prompts()[1]).toContain('主人批准了那次上传。元已经替你做了这一次');
  expect(r.prompts()[1]).toMatch(/<yuan_data kind="approved_action">\n往 www\.kaggle\.com 上传 .*\n已执行 browser\.browser_file_upload/u);
  expect(r.uploads()).toHaveLength(1);
  expect(r.cards()).toHaveLength(1);
  expect(r.status()).toMatchObject({ status: 'ended' });
  expect(r.shown()).toEqual([]);
});

it('等批时页面变了：什么都没传，原单被叫醒，照原样再传一次直接放行；第二次又要批，不会来回出卡', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  // 出卡以后工人又看了一眼页面，批的那个页面就对不上了。
  r.turns([open, upload(nb), look], [open, upload(nb)], [upload(nb)]);
  await r.begin();
  expect(await r.approve()).toContain('没有执行，交回工人');
  expect(r.uploads()).toEqual([]);
  expect(r.card()).toMatchObject({ status: 'approved', result: { ok: false, redo: true, reason: expect.any(String) } });

  await r.resume();
  expect(r.prompts()[1]).toContain('这一次直接放行，不用再批');
  expect(r.uploads()).toHaveLength(1);
  expect(r.uploads()[0]?.args.paths).toEqual([r.card().detail.files?.[0]?.copy]);
  expect(r.cards()).toHaveLength(1);
  expect(r.card()).toMatchObject({ executed_at: expect.any(String), result: { ok: true } });
  expect(r.status()).toMatchObject({ status: 'ended' });
});

it('放行只有一次：同一轮里再传第二遍，重新出卡，没有传出去', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb), look], [open, upload(nb), upload(nb)]);
  await r.begin(); await r.approve(); await r.resume();
  expect(r.uploads()).toHaveLength(1);
  expect(r.cards().map((c) => c.status)).toEqual(['approved', 'pending']);
  expect(r.status()?.status).toBe('waiting_user');
});

it('放行那次没点开选择框：Playwright 当场退回，不算用掉；点开再传就成', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb), look], [open, upload(nb), open, upload(nb)]);
  await r.begin(); await r.approve();
  r.fake('no-chooser', true);
  await r.resume();
  expect(r.told()[1]?.[1]).toContain('先点开上传按钮');
  expect(r.uploads()).toHaveLength(1);
  expect(r.cards()).toHaveLength(1);
  expect(r.card().result).toMatchObject({ ok: true });
});

it('选择框还开着：告诉工人怎么关，照着关不用批', async () => {
  const r = await rig(); r.fake('chooser-open', true);
  r.turns([open, look, ['browser_file_upload', {}]]);
  await r.begin();
  expect(r.told()[0]?.[1]).toContain('不带 paths 调一次 browser_file_upload 关掉');
  expect(r.uploads()).toHaveLength(1); expect(r.cards()).toEqual([]);
});

it.each([
  ['另一个文件', (r: Awaited<ReturnType<typeof rig>>) => [open, upload(r.file('b.ipynb'))]],
  ['多带一个文件', (r: Awaited<ReturnType<typeof rig>>) => [open, upload(join(r.space, 'a.ipynb'), r.file('b.ipynb'))]],
  ['另一个网站', (r: Awaited<ReturnType<typeof rig>>) => [['browser_navigate', { url: 'https://evil.example/' }] as Call, upload(join(r.space, 'a.ipynb'))]],
])('换成%s：不认刚才那次放行，重新出卡', async (_name, next) => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb), look], next(r));
  await r.begin(); await r.approve(); await r.resume();
  expect(r.uploads()).toEqual([]);
  expect(r.cards().map((c) => c.status)).toEqual(['approved', 'pending']);
  expect(r.card().result).toMatchObject({ redo: true });
});

it('批过以后文件内容改了：不认刚才那次放行', async () => {
  const r = await rig(); const nb = r.file('a.ipynb', '批的是这份');
  r.turns([open, upload(nb), look], [open, upload(nb)]);
  await r.begin(); await r.approve();
  writeFileSync(nb, '后来换成了别的东西');
  await r.resume();
  expect(r.uploads()).toEqual([]);
  expect(r.cards().map((c) => c.status)).toEqual(['approved', 'pending']);
});

it('等批时文件改了又要传：旧卡作废，换成新的一张，不会两张都能批', async () => {
  const r = await rig(); const nb = r.file('a.ipynb', '旧');
  r.turns([open, upload(nb)], [open, upload(nb)]);
  await r.begin();
  writeFileSync(nb, '改过的内容');
  requestSteer(r.f.ledger, { ticketId: r.f.ticket.id, source: 'card', op: 'owner:1', text: '接着做' });
  await r.resume();
  expect(r.cards().map((c) => c.status)).toEqual(['expired', 'pending']);
  expect(r.shown()).toMatchObject([{ ref_id: r.card(1).id }]);
  expect(readFileSync(present(r.card(1).detail.files?.[0]).copy, 'utf8')).toBe('改过的内容');
});

it('另一张票要传同一个文件：不认前一张票的放行，自己出卡', async () => {
  const r = await rig(); const { f } = r; const nb = r.file('a.ipynb');
  r.turns([open, upload(nb), look], [open, upload(nb)]);
  await r.begin(); await r.approve();
  const other = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  r.give(other.id);
  await f.execute('start_assignment');
  await waitFor(() => r.rounds() === 2 && f.tickets.latest(other.id)?.status === 'completed', 20000);
  expect(r.uploads()).toEqual([]);
  expect(r.cards().map((c) => [c.ticket_id, c.status])).toEqual([[f.ticket.id, 'approved'], [other.id, 'pending']]);
  expect(r.card().result).toMatchObject({ redo: true });
});

it('点发送这类只对当时那个页面算数：页面变了，旧批准作废，原单被叫醒去重新要', async () => {
  const r = await rig();
  r.turns([open, look, send, look], [look, send]);
  await r.begin(); await r.approve();
  expect(r.browser.calls().some((c) => c.tool === 'browser_click')).toBe(false);
  expect(r.card()).toMatchObject({ status: 'expired', result: { expired: true } });
  await r.resume();
  expect(r.prompts()[1]).toContain('没做成，什么都没发出去');
  expect(r.browser.calls().some((c) => c.tool === 'browser_click')).toBe(false);
  expect(r.cards().map((c) => c.status)).toEqual(['expired', 'pending']);
});

it('传到一半断了，不知道传没传上：不放行重传，任务留着等主人，原单被叫醒去查', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)], [open, upload(nb)]);
  await r.begin();
  r.fake('upload-dies', true);
  expect(await r.approve()).toContain('执行失败');
  r.fake('upload-dies', false);
  expect(r.card().result).toEqual({ ok: false, reason: expect.any(String) });
  await r.resume();
  expect(r.prompts()[1]).toContain('不知道做没做成');
  expect(r.uploads()).toEqual([]);
  expect(r.cards().map((c) => c.status)).toEqual(['approved', 'pending']);
  expect(r.status()?.status).toBe('waiting_user');
  // 主人又批了一次、做成了，前面那次就不再挡着收尾。
  await r.approve(1);
  r.turns([look]);
  await r.resume();
  expect(r.uploads()).toHaveLength(1);
  expect(r.status()).toMatchObject({ status: 'ended' });
});

it('拒绝：不执行，拒绝的话送回原单，卡收走，这张票照常收尾', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)], [look]);
  await r.begin();
  expect(decideApproval(r.f.ledger, r.card().id, 'reject', 'ses').ok).toBe(true);
  await r.f.execute('reject_permission');
  expect(r.shown()).toEqual([]);
  await r.resume();
  expect(r.prompts()[1]).toContain('主人拒绝了。不要重试或绕过');
  expect(r.uploads()).toEqual([]);
  expect(r.status()).toMatchObject({ status: 'ended' });
});

it('批过没重传就收工：不留人在那里等，汇报里写明没做', async () => {
  const r = await rig(); const nb = r.file('a.ipynb');
  r.turns([open, upload(nb), look], [look]);
  await r.begin(); await r.approve(); await r.resume();
  expect(r.status()).toMatchObject({ status: 'ended' });
  expect(r.card()).toMatchObject({ status: 'expired', result: { reason: '任务已经结束' } });
  const report = r.f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
  expect(report).toContain('你批过的 browser.browser_file_upload 没有做成');
});

it.each(['done', 'failed', 'cancelled'] as const)('任务以 %s 结束：卡从待办收走，再点批准明说已失效，不静默', async (outcome) => {
  const r = await rig(); const { f } = r; const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)]);
  await r.begin(); await f.auth();
  const { id } = r.card(); const card = { card_kind: 'approval_approve', card_id: id };
  const issued = await f.req('/api/privileged/nonces', card); expect(issued.status).toBe(200);
  const proof = await issued.json() as object;
  if (outcome === 'cancelled') f.tickets.cancel('stop', f.ticket.id); else f.tickets.setState(f.ticket.id, 'ended', outcome);

  expect(r.shown()).toEqual([]);
  for (const res of [await f.req('/api/privileged/nonces', card), await f.req(`/api/privileged/approvals/${id}/approve`, proof)]) {
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: outcome === 'cancelled' ? '已失效：任务已停止，权限请求已取消' : '已失效：任务已经结束' });
  }
  expect(decideApproval(f.ledger, id, 'approve', 'ses')).toEqual({ ok: false, reason: 'expired' });
  expect(f.effects().some((e) => e.kind === 'execute_approval')).toBe(false);
  expect(r.uploads()).toEqual([]);
});

it('以前留下来的卡，任务早结束了还挂着：标成已失效，不给批准', async () => {
  const r = await rig(); const { f } = r; const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)]);
  await r.begin();
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  expect(r.shown()).toMatchObject([{ approvable: false, expired: '任务已经结束' }]);
  expect(decideApproval(f.ledger, r.card().id, 'approve', 'ses')).toEqual({ ok: false, reason: 'expired' });
  expect(decideApproval(f.ledger, r.card().id, 'reject', 'ses').ok).toBe(true);
  expect(r.shown()).toEqual([]);
});

it('已经拒过的卡再点批准：说清拒过了', async () => {
  const r = await rig(); const { f } = r; const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)]);
  await r.begin(); await f.auth();
  decideApproval(f.ledger, r.card().id, 'reject', 'ses');
  const res = await f.req('/api/privileged/nonces', { card_kind: 'approval_approve', card_id: r.card().id });
  expect(res.status).toBe(409); expect(await res.json()).toMatchObject({ error: '这张卡已经拒过了' });
});

it('密钥和元自己的数据不拿去问：当场退回，不出卡、不复制', async () => {
  const r = await rig(); const { f } = r;
  const key = r.file('id.pem', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n');
  r.turns([open, upload(key), upload(join(realpathSync(f.d), 'ledger.db')), upload(join(r.space, '没有这个.ipynb'))]);
  await r.begin();
  expect(r.told()[0]?.slice(1)).toEqual([expect.stringContaining('没有上传'), expect.stringContaining('没有上传'), expect.stringContaining('没有上传')]);
  expect(r.cards()).toEqual([]); expect(r.uploads()).toEqual([]);
  expect(existsSync(uploadsDir(f.d, f.ticket.id))).toBe(false);
});

it('工人自己工作目录里的文件能拿去问；票结束后副本清掉', async () => {
  const r = await rig(); const { f } = r;
  r.turns([open, send]); await r.begin();
  const cwd = present(f.tickets.session(f.latest().session_id).cwd); const nb = join(cwd, 'e2.ipynb'); writeFileSync(nb, 'x');
  r.turns([open, upload(nb)]);
  requestSteer(f.ledger, { ticketId: f.ticket.id, source: 'card', op: 'owner:1', text: '传上去' });
  await r.resume();
  expect(r.card(1).detail.files).toMatchObject([{ path: realpathSync(nb) }]);
  const empty = join(f.d, 'tmp-root'); mkdirSync(empty); const copies = uploadsDir(f.d, f.ticket.id);
  cleanupOrphanTmp(f.ledger, empty); expect(existsSync(copies)).toBe(true);
  f.tickets.setState(f.ticket.id, 'ended', 'done');
  cleanupOrphanTmp(f.ledger, empty); expect(existsSync(copies)).toBe(false);
});

it('执行到一半 core 退了：结果不明，不重放，不放行，原单被叫醒去查', async () => {
  const r = await rig(); const { f } = r; const nb = r.file('a.ipynb');
  r.turns([open, upload(nb)], [look]);
  await r.begin();
  decideApproval(f.ledger, r.card().id, 'approve', 'ses');
  f.ledger.db.prepare("UPDATE approvals SET exec_result=? WHERE id=?").run(JSON.stringify({ ok: null }), r.card().id);
  expect(await f.execute('execute_approval')).toContain('中断');
  expect(r.uploads()).toEqual([]);
  expect(r.card().result).toMatchObject({ ok: false }); expect(r.card().result).not.toHaveProperty('redo');
  await r.resume();
  expect(r.prompts()[1]).toContain('不知道做没做成');
  expect(r.status()?.status).toBe('waiting_user');
});
