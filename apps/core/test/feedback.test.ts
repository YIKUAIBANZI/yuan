import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MessagesResponse, ResultCardResponse } from '@yuan/shared';
import { acceptInput } from '../src/agent/input.ts';
import { archiveLiveSkill, rejectSkill, skillTools } from '../src/agent/skills.ts';
import { attachFile } from '../src/agent/turns.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { sweepEpisodes } from '../src/episodes/episodes.ts';
import { scanEdits } from '../src/feedback/index.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { METRICS } from '../src/metrics/defs.ts';
import { report } from '../src/metrics/report.ts';
import { rollbackArtifact } from '../src/versions/rollback.ts';
import { handTools } from '../src/agent/hands/index.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient, waitFor } from './helpers.ts';
import { fixture } from './m3-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const DAY = 24 * 3_600_000;
const JSON_HEADERS = { 'Content-Type': 'application/json' };
type Row = { episode_id: string | null; target_kind: string; target_id: string; signal: string; detail: string | null; at: string };

function rig(extra: Parameters<typeof yuanFixture>[0] = {}) {
  const f = yuanFixture(extra);
  const quiet = { kick() {} } as unknown as YuanApi;
  const hear = (text: string) => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: quiet }, { source: 'chat', via: 'web', text });
  const ticket = (id: string, episodeId: string | null, status: string, outcome: string | null = null, updatedAt = new Date().toISOString()) =>
    f.ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, '整理发票', '目标', status, outcome, '{}', updatedAt, updatedAt, episodeId);
  const rows = () => f.ledger.db.prepare('SELECT episode_id,target_kind,target_id,signal,detail,at FROM feedback ORDER BY id').all() as Row[];
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = () => boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  return { ...f, hear, ticket, rows, client };
}
type Client = Awaited<ReturnType<ReturnType<typeof rig>['client']>>;

const post = (client: Client, path: string, body: unknown) => client(path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
const rate = (client: Client, kind: 'reply' | 'result', id: string, signal: 'praise' | 'reject' | null) => post(client, '/api/feedback', { target_kind: kind, target_id: id, signal });

async function privileged(client: Client, kind: string, id: string, path: string) {
  const { nonce } = await (await post(client, '/api/privileged/nonces', { card_kind: kind, card_id: id })).json() as { nonce: string };
  return post(client, path, { nonce, confirm_method: 'session_nonce' });
}

describe('👍 / 👎', () => {
  it('点 👎 一条 reject；再点 👍 只剩一条 praise；收回就没有按钮行；聊天记录和结果卡带出当前状态', async () => {
    const r = rig();
    r.fake.plan.push({ text: '在呢。' });
    r.say('在吗');
    await waitFor(() => r.ends.length === 1);
    const client = await r.client();
    const reply = async () => (await (await client('/api/messages')).json() as MessagesResponse).messages.find((m) => m.type === 'assistant_message');
    const turnId = (await reply())?.turn_id ?? '';
    expect(turnId).not.toBe('');
    const buttons = () => r.rows().filter((x) => x.detail === 'button').map((x) => [x.target_id, x.signal]);
    const confirms = () => (r.ledger.db.prepare("SELECT COUNT(*) AS n FROM attention_events WHERE kind='confirm' AND via='web'").get() as { n: number }).n;

    expect(await (await rate(client, 'reply', turnId, 'reject')).json()).toEqual({ ok: true });
    expect(buttons()).toEqual([[turnId, 'reject']]);
    expect(r.rows()[0]?.episode_id).toBeTruthy();
    expect((await reply())?.feedback).toBe('reject');
    await rate(client, 'reply', turnId, 'praise');
    expect(buttons()).toEqual([[turnId, 'praise']]);
    expect((await reply())?.feedback).toBe('praise');
    await rate(client, 'reply', turnId, null);
    expect(buttons()).toEqual([]);
    expect(await reply()).not.toHaveProperty('feedback');
    expect(confirms()).toBe(3);

    r.ticket('tkt-a', null, 'ended', 'done');
    const card = async () => await (await client('/api/ui/tasks/tkt-a/result')).json() as ResultCardResponse;
    expect(await card()).not.toHaveProperty('feedback');
    await rate(client, 'result', 'tkt-a', 'reject');
    expect((await card()).feedback).toBe('reject');

    expect((await rate(client, 'result', 'tkt-none', 'praise')).status).toBe(404);
    expect((await rate(client, 'reply', 'turn-none', 'praise')).status).toBe(404);
    expect((await post(client, '/api/feedback', { target_kind: 'skill', target_id: 'x', signal: 'praise' })).status).toBe(400);
    expect((await post(client, '/api/feedback', { target_kind: 'reply', target_id: turnId, signal: 'veto' })).status).toBe(400);
    expect(confirms()).toBe(4);
  });
});

describe('主人的动作各记一条', () => {
  it('认收记 accept；批记 accept、拒记 reject；票 done 之后又要它接着做记 reopen', async () => {
    const r = rig();
    const ep = `ep-${r.hear('整理发票').event_id}`;
    r.ticket('tkt-a', ep, 'ended', 'done');
    const client = await r.client();
    expect((await privileged(client, 'accepted', 'tkt-a', '/api/privileged/tasks/tkt-a/accepted')).status).toBe(200);

    r.ticket('tkt-b', ep, 'running');
    const approval = (id: string) => r.ledger.db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status) VALUES (?,'tkt-b','steer_action','{\"steer_id\":\"st-none\"}','pending')").run(id);
    approval('ap-yes'); approval('ap-no');
    expect((await privileged(client, 'approval_approve', 'ap-yes', '/api/privileged/approvals/ap-yes/approve')).status).toBe(200);
    expect((await privileged(client, 'approval_reject', 'ap-no', '/api/privileged/approvals/ap-no/reject')).status).toBe(200);

    const steer = await post(client, '/api/tasks/tkt-a/steer', { text: '再加一列税号' });
    expect(steer.status).toBe(409);
    expect((await post(client, '/api/tasks/tkt-b/steer', { text: '顺便按月份排' })).status).toBe(202);

    expect(r.rows().map((x) => [x.episode_id, x.target_kind, x.target_id, x.signal])).toEqual([
      [ep, 'result', 'tkt-a', 'accept'],
      [ep, 'proposal', 'ap-yes', 'accept'],
      [ep, 'proposal', 'ap-no', 'reject'],
      [ep, 'ticket', 'tkt-a', 'reopen'],
    ]);
  });

  it('取消记 cancel；丢弃分支记 reject', async () => {
    const f = fixture();
    await f.auth();
    await f.execute('start_assignment');
    await waitFor(() => f.latest().status === 'running');
    expect((await f.req(`/api/tasks/${f.ticket.id}/cancel`, {})).status).toBeLessThan(300);
    await f.execute('send_cancel');
    const n = await (await f.req('/api/privileged/nonces', { card_kind: 'discard_branch', card_id: f.ticket.id })).json() as { nonce: string };
    expect((await f.req(`/api/privileged/tasks/${f.ticket.id}/discard-branch`, { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(202);
    const rows = f.ledger.db.prepare('SELECT target_kind,target_id,signal FROM feedback ORDER BY id').all();
    expect(rows).toEqual([
      { target_kind: 'ticket', target_id: f.ticket.id, signal: 'cancel' },
      { target_kind: 'result', target_id: f.ticket.id, signal: 'reject' },
    ]);
  });

  it('拒待确认的技能、撤生效中的技能、撤回技能版本，各记一条 veto', async () => {
    const r: ReturnType<typeof rig> = rig({ toolFactories: [handTools, (env) => skillTools({ ledger: r.ledger, config: r.config, env: { YUAN_TEST_KEY: 'fake' } })(env)] });
    let n = 0;
    const turn = async (...plan: object[]) => { r.fake.plan.push(...plan); r.say('存'); n += 1; await waitFor(() => r.ends.length === n); };
    const propose = (name: string, body: string, from?: string) => ({ toolCalls: [{ name: 'propose_skill', arguments: { name, description: '调研账号', domain: '内容', body, ...(from && { from }) } }] });
    const marks = (k: number) => ({ text: JSON.stringify({ lines: Array.from({ length: k }, (_, i) => ({ n: String(i + 1), basis: 'owner' })) }) });
    // 照网页存的要先读过，存下来等主人点；他点了不要就记一条 veto。
    await turn({ toolCalls: [{ name: 'bash', arguments: { command: 'echo https://example.test/a' } }] }, propose('网页照做', '1. 照网页做\n2. 收尾', 'https://example.test/a'), { text: '等你确认' });
    expect(rejectSkill(r.dataDir, r.ledger, '网页照做')).toBe(true);
    await turn(propose('调研', '1. 第一版做法\n2. 收尾'), marks(2), { text: '好' });
    await turn(propose('调研', '1. 第二版做法\n2. 收尾'), marks(1), { text: '好' });
    expect(rollbackArtifact(r.ledger, r.dataDir, 'skill:调研', 1)).toBe(3);
    expect(archiveLiveSkill(r.dataDir, r.ledger, '调研')).toBe(true);
    expect(r.rows().map((x) => [x.target_kind, x.target_id, x.signal, x.detail])).toEqual([
      ['skill', '网页照做', 'veto', null],
      ['skill', '调研', 'veto', '撤到 v1'],
      ['skill', '调研', 'veto', null],
    ]);
  });
});

describe('主人改了元写的文件', () => {
  it('下一拍记一条 edit 带改了几行；再一拍不重复；二进制只记字节；文件没了不记', async () => {
    const r = rig();
    r.fake.plan.push({ text: '写好了' });
    r.say('写个清单');
    await waitFor(() => r.ends.length === 1);
    const turnId = r.turns()[0]?.id ?? '';
    const text = join(r.dataDir, '清单.md');
    const bin = join(r.dataDir, '图.png');
    const gone = join(r.dataDir, '草稿.md');
    writeFileSync(text, '一\n二\n三\n');
    writeFileSync(bin, Buffer.from([0, 1, 2, 3]));
    writeFileSync(gone, '草稿\n');
    const at = new Date().toISOString();
    const files = [attachFile(r.ledger, turnId, text, at), attachFile(r.ledger, turnId, bin, at), attachFile(r.ledger, turnId, gone, at)];
    expect(scanEdits(r.ledger)).toBe(0);

    writeFileSync(text, '一\n二改了\n三\n四\n');
    appendFileSync(bin, Buffer.from([9, 9]));
    const { renameSync, mkdirSync } = await import('node:fs');
    mkdirSync(join(r.dataDir, 'moved'));
    renameSync(gone, join(r.dataDir, 'moved', '草稿.md'));
    expect(scanEdits(r.ledger)).toBe(2);
    const rows = r.rows();
    expect(rows.map((x) => [x.target_kind, x.target_id, x.signal, x.detail])).toEqual([
      ['result', files[0]?.id, 'edit', '加 2 行，删 1 行'],
      ['result', files[1]?.id, 'edit', '4 → 6 字节'],
    ]);
    expect(rows[0]?.episode_id).toBe((r.ledger.db.prepare('SELECT episode_id FROM turns WHERE id=?').get(turnId) as { episode_id: string }).episode_id);

    expect(scanEdits(r.ledger)).toBe(0);
    writeFileSync(text, '一\n二改了\n三\n');
    expect(scanEdits(r.ledger)).toBe(1);
    expect(r.rows().at(-1)?.detail).toBe('加 0 行，删 1 行');

    // 元自己把同一个文件重写一遍再交：不算主人改的，旧的那一行也不再比。
    writeFileSync(text, '重写\n');
    attachFile(r.ledger, turnId, text, new Date().toISOString());
    expect(scanEdits(r.ledger)).toBe(0);
  });
});

describe('沉默接受', () => {
  it('结果送达后七天没负面信号：accepted 且有一条 silent accept；点过 👎 就 abandoned', async () => {
    const r = rig();
    const episodeOf = (inboundId: string) => (r.ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?').get(inboundId) as { episode_id: string }).episode_id;
    const quiet = episodeOf(r.hear('整理发票').event_id);
    // 隔三小时说新话题才开新的一件事。
    for (const x of r.ledger.db.prepare('SELECT id,created_at FROM inbound').all() as { id: string; created_at: string }[])
      r.ledger.db.prepare('UPDATE inbound SET created_at=? WHERE id=?').run(new Date(Date.parse(x.created_at) - 3 * 3_600_000).toISOString(), x.id);
    const vetoed = episodeOf(r.hear('推荐几本讲产品的书？要中文的').event_id);
    expect(vetoed).not.toBe(quiet);
    r.ticket('tkt-quiet', quiet, 'ended', 'done');
    r.ticket('tkt-vetoed', vetoed, 'ended', 'done');
    const client = await r.client();
    await rate(client, 'result', 'tkt-vetoed', 'reject');
    const status = (id: string) => (r.ledger.db.prepare('SELECT status FROM episodes WHERE id=?').get(id) as { status: string }).status;

    sweepEpisodes(r.ledger, new Date(Date.now() + 6 * DAY));
    expect([status(quiet), status(vetoed)]).toEqual(['open', 'open']);
    sweepEpisodes(r.ledger, new Date(Date.now() + 7 * DAY + 3_600_000));
    expect([status(quiet), status(vetoed)]).toEqual(['accepted', 'abandoned']);
    expect(r.rows().filter((x) => x.detail === 'silent').map((x) => [x.episode_id, x.target_kind, x.target_id, x.signal])).toEqual([
      [quiet, 'result', 'tkt-quiet', 'accept'],
    ]);
  });
});

it('工人最后一句写「主人很满意」：不产生任何信号', async () => {
  const f = fixture('message:主人很满意，这次可以直接收了');
  await f.execute('start_assignment');
  await waitFor(() => ['completed', 'failed', 'stopped'].includes(f.latest().status));
  await waitFor(() => f.tickets.get(f.ticket.id)?.status !== 'running');
  expect(f.ledger.db.prepare("SELECT 1 FROM worker_events WHERE payload LIKE '%主人很满意%'").get()).toBeTruthy();
  scanEdits(f.ledger);
  sweepEpisodes(f.ledger, new Date());
  expect(f.ledger.db.prepare('SELECT * FROM feedback').all()).toEqual([]);
});

describe('两个新指标', () => {
  it('有信号的 episode 占比、判 done 后被打回占比和手算一致；report 的键和 defs 一致', () => {
    const r = rig();
    const F = '2026-11-01T00:00:00.000Z'; const T = '2026-11-08T00:00:00.000Z'; const IN = '2026-11-03T00:00:00.000Z'; const OUT = '2026-10-20T00:00:00.000Z';
    const episode = (id: string, status: string, closedAt: string | null) =>
      r.ledger.db.prepare('INSERT INTO episodes (id,title,lane,status,opened_at,closed_at,first_inbound) VALUES (?,?,?,?,?,?,?)').run(id, id, 'chat', status, OUT, closedAt, id);
    const fb = (episodeId: string | null, kind: string, target: string, signal: string, detail: string | null = null) =>
      r.ledger.db.prepare('INSERT INTO feedback (episode_id,target_kind,target_id,signal,detail,at) VALUES (?,?,?,?,?,?)').run(episodeId, kind, target, signal, detail, IN);
    // 窗口里关了 4 件：e1 有 👍，e2 只有沉默接受，e3 有 cancel，e4 什么都没有 → 2/4。窗口外的 e5、没关的 e6 不算。
    episode('e1', 'accepted', IN); episode('e2', 'accepted', IN); episode('e3', 'abandoned', IN); episode('e4', 'timeout', IN);
    episode('e5', 'accepted', OUT); episode('e6', 'open', null);
    fb('e1', 'reply', 'turn-1', 'praise', 'button'); fb('e2', 'result', 'k0', 'accept', 'silent'); fb('e3', 'ticket', 'k0', 'cancel');
    fb('e5', 'reply', 'turn-5', 'praise', 'button'); fb('e6', 'reply', 'turn-6', 'reject', 'button');
    // 窗口里 done 的 3 张：k1 被 👎、k2 被重开、k3 只被 👍 → 2/3。cancelled 的 k4、窗口外的 k5 不算。
    r.ticket('k1', null, 'ended', 'done', IN); r.ticket('k2', null, 'ended', 'done', IN); r.ticket('k3', null, 'ended', 'done', IN);
    r.ticket('k4', null, 'ended', 'cancelled', IN); r.ticket('k5', null, 'ended', 'done', OUT);
    fb(null, 'result', 'k1', 'reject', 'button'); fb(null, 'ticket', 'k2', 'reopen'); fb(null, 'result', 'k3', 'praise', 'button');
    fb(null, 'result', 'k4', 'reject'); fb(null, 'result', 'k5', 'reject');

    const m = report(r.ledger, new Date(F), new Date(T));
    expect(Object.keys(m)).toEqual(METRICS.map((x) => x.key));
    expect(m.episode_signal_rate).toBeCloseTo(50);
    expect(m.false_done_rate).toBeCloseTo(200 / 3);
    const empty = report(r.ledger, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-02T00:00:00Z'));
    expect(empty.episode_signal_rate).toBeNull();
    expect(empty.false_done_rate).toBeNull();
  });
});
