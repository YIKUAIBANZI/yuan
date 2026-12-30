// 派活时工人由元挑；元没挑，core 按主人排的次序取第一个能派（装了、登录了、额度没被挡）的。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerQuota } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { dispatchBlocks, taskTools } from '../src/agent/tools/tasks.ts';
import { quotaUntil } from '../src/workers/quota.ts';
import { initDataDir } from '../src/init.ts';
import { codexHome } from '../src/workers/codex.ts';
import { present, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const fn of cleanup.splice(0).reverse()) fn(); });
type Dispatched = { ok: boolean; ticket_id: string; worker: string; task_dir?: string; text: string };
const quota = (reset_text: string | null): WorkerQuota => ({ raw: 'r', reset_text, message: 'm' });
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi);

function fixture(paid = false) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-pick-'))); initDataDir(d);
  const ledger = new Ledger(d);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ opus: { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' }, ...(paid && { flash: { adapter: 'yuan-agent' as const, executable: 'bundled', model: 'm1' } }) });
  const apiModels = () => [{ id: 'm1', label: 'Flash', spec: {} as never }];
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  // 临时目录当 home，放一份 Codex 登录凭据：两个工人都算能派。
  mkdirSync(codexHome(d), { recursive: true }); writeFileSync(join(codexHome(d), 'auth.json'), '{}');
  let turns = 0;
  // 每单换一件不相像的事：标题像旧单会先被退回问是不是同一件。
  const jobs = ['调研', '对账', '翻译说明书', '整理照片', '画海报', '订行程', '清邮件', '剪视频'];
  let pinned: string | undefined;
  const tool = () => present(taskTools({ status: { env: { HOME: d }, apiModels }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++turns}`, threadId: 'thr-main', wake() {}, updated() {}, pin: () => pinned === undefined ? undefined : { worker: pinned } }).find((t) => t.name === 'dispatch_task'));
  const dispatch = async (args: Record<string, unknown> = {}) => (await tool().execute('call', { title: present(jobs[turns - 1]), goal: '写成文档', ...args })).details as Dispatched;
  const assigned = (ticketId: string) => present(ledger.db.prepare('SELECT id,worker FROM assignments WHERE ticket_id=?').get(ticketId) as { id: string; worker: string } | undefined);
  // 给某个工人记一条额度事件：挂在它名下的一张票上，时间由测试定。
  const hitQuota = async (worker: string, q: WorkerQuota, when: Date, ran?: string) => {
    const r = await dispatch({ worker, keep_worker: true });
    if (ran) ledger.db.prepare("INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,'init_verified',?,?)").run(assigned(r.ticket_id).id, JSON.stringify({ model: ran }), when.toISOString());
    ledger.db.prepare("INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,'worker_quota',?,?)").run(assigned(r.ticket_id).id, JSON.stringify(q), when.toISOString());
  };
  const roster = () => present(dispatchBlocks({ ledger, workers, status: { env: { HOME: d }, apiModels: () => [] } }).find((b) => b.name === '工人')?.text);
  const mandate = (ticketId: string) => JSON.parse((ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(ticketId) as { mandate: string }).mandate) as { keep_worker?: boolean };
  const pin = (worker: string) => { pinned = worker; };
  return { roster, dispatch, assigned, hitQuota, mandate, pin, ledger };
}

it('没传 worker：派给配置里的第一个；不带 repo 照旧有任务目录，返回和那句话都带工人名', async () => {
  const f = fixture();
  const r = await f.dispatch();
  expect(r).toMatchObject({ ok: true, worker: 'opus', task_dir: expect.stringContaining('调研') });
  expect(r.text).toContain('派给 opus');
  expect(r.text).toContain(`在 ${r.task_dir ?? ''} 里做`);
  expect(f.assigned(r.ticket_id).worker).toBe('opus');
});

it('第一个工人额度没到恢复时间：派给第二个；到点后派回第一个', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('opus', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  expect((await f.dispatch()).worker).toBe('codex');
  vi.setSystemTime(at(2026, 11, 26, 15, 1));
  expect((await f.dispatch()).worker).toBe('opus');
});

it('额度事件没给恢复时间：记下后 5 小时内算挡住', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('opus', quota(null), at(2026, 11, 26, 9));
  expect((await f.dispatch()).worker).toBe('codex');
  vi.setSystemTime(at(2026, 11, 26, 14, 1));
  expect((await f.dispatch()).worker).toBe('opus');
});

it('两个都被挡住：派给第一个', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('opus', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  await f.hitQuota('codex', quota('Nov 27th, 2026 8:00 AM'), at(2026, 11, 26, 9));
  expect((await f.dispatch()).worker).toBe('opus');
});

it('元点名的工人额度被挡就退回、列出能派的；主人点名的照用', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('codex', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  const no = await f.dispatch({ worker: 'codex' }) as unknown as { ok: boolean; code: string; reason: string };
  expect(no).toMatchObject({ ok: false, code: 'worker_blocked' });
  expect(no.reason).toContain('codex 额度用完，约 15:00 恢复。现在能派的：opus（擅长：');
  const r = await f.dispatch({ worker: 'codex', keep_worker: true });
  expect(r.worker).toBe('codex');
  expect(f.assigned(r.ticket_id).worker).toBe('codex');
  expect(await f.dispatch({ worker: 'nobody' })).toMatchObject({ ok: false, code: 'worker_unknown' });
});

it('每轮背景列出每个工人的名字、哪家、模型和额度', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  expect(f.roster()).toContain('- opus：Claude Code，模型 跟账号默认，可用');
  expect(f.roster()).toContain('- codex：Codex，模型 跟账号默认，可用');
  await f.hitQuota('opus', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  await f.hitQuota('codex', quota('Nov 27th, 2026 8:05 AM'), at(2026, 11, 26, 9));
  expect(f.roster()).toContain('- opus：Claude Code，模型 跟账号默认，额度用完，约 15:00 恢复');
  expect(f.roster()).toContain('- codex：Codex，模型 跟账号默认，额度用完，约 11月27日 08:05 恢复');
});

it('恢复时间按两家的原文认，认不出按 5 小时', () => {
  const t = at(2026, 11, 9, 20);
  expect(quotaUntil(quota('Nov 10 at 3am'), t)).toEqual(at(2026, 11, 10, 3));
  expect(quotaUntil(quota('Nov 11th, 2026 3:48 PM'), t)).toEqual(at(2026, 11, 11, 15, 48));
  expect(quotaUntil(quota('3pm (Asia/Shanghai)'), t)).toEqual(at(2026, 11, 10, 15));
  expect(quotaUntil(quota('11pm'), t)).toEqual(at(2026, 11, 9, 23));
  expect(quotaUntil(quota('Jan 2 at 3am'), at(2026, 12, 30, 9))).toEqual(at(2027, 1, 2, 3));
  expect(quotaUntil(quota(null), t)).toEqual(at(2026, 11, 10, 1));
  expect(quotaUntil(quota('next Tuesday'), t)).toEqual(at(2026, 11, 10, 1));
});

it('一轮派两件活给两个点名的工人：各挂在各自名下，名册那行带模型、擅长和手上几件', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '难的', worker: 'opus' });
  const b = await f.dispatch({ title: '复核', worker: 'codex' });
  expect(f.assigned(a.ticket_id).worker).toBe('opus');
  expect(f.assigned(b.ticket_id).worker).toBe('codex');
  const lines = f.roster();
  expect(lines).toContain('- opus：Claude Code，模型 跟账号默认，可用，手上 1 件；擅长：一般的写代码、改代码、写文档');
  expect(lines).toContain('- codex：Codex，模型 跟账号默认，可用，手上 1 件；擅长：写代码，和 Claude 互相复核');
});


it('主人 @ 点名的工人额度被挡照样派，单上记着不许换人', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('codex', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  f.pin('codex');
  const r = await f.dispatch({ worker: 'opus' });
  expect(r).toMatchObject({ ok: true, worker: 'codex' });
  expect(f.mandate(r.ticket_id).keep_worker).toBe(true);
});

it('额度读数到 99% 的工人，元点名也退回', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  quotaSample(f.ledger, { who: 'brain:codex', window: 'primary', windowMins: 300, usedPct: 99, resetsAt: at(2026, 11, 26, 13).toISOString(), at: at(2026, 11, 26, 9).toISOString() });
  const no = await f.dispatch({ worker: 'codex' }) as unknown as { code: string; reason: string };
  expect(no.code).toBe('worker_blocked');
  expect(no.reason).toContain('codex 额度用完，约 13:00 恢复');
  expect((await f.dispatch()).worker).toBe('opus');
});

it('一个型号用完：同型号再派被退回，换个型号照派', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('opus', { raw: "You've hit your Fable limit · resets Dec 1 at 3am. Switch to another model to continue.", reset_text: 'Dec 1 at 3am', message: 'm' }, at(2026, 11, 26, 9), 'claude-fable-5-2');
  expect(f.roster()).toContain('- opus：Claude Code，模型 跟账号默认，额度用完，约 12月1日 03:00 恢复');
  const no = await f.dispatch({ worker: 'opus', model: 'fable' }) as unknown as { code: string; reason: string };
  expect(no.code).toBe('worker_blocked');
  expect(no.reason).toContain('主人点名非要 opus 的，带 keep_worker 再派');
  expect(await f.dispatch({ worker: 'opus', model: 'sonnet' })).toMatchObject({ ok: true, worker: 'opus' });
});

it('只剩按量付费的能接：照派给点名的，说几点自己开工、要马上做得先问主人；一个都没有就只说几点', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  for (const paid of [true, false]) {
    const f = fixture(paid);
    await f.hitQuota('opus', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
    await f.hitQuota('codex', quota('Nov 26 at 4pm'), at(2026, 11, 26, 9));
    const r = await f.dispatch({ worker: 'codex' });
    expect(r).toMatchObject({ ok: true, worker: 'codex' });
    expect(r.text).toContain('codex 额度用完，约 16:00 恢复，到点自己开工');
    expect(r.text.includes('要马上做可以换 flash，按量付费，先问主人')).toBe(paid);
  }
});

it('余额用完的工人不标成挡住，但不列进能派的；之后做成过一轮就又算', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture(true);
  await f.hitQuota('opus', { raw: "You're out of usage credits. Add funds to continue.", reset_text: null, message: 'm' }, at(2026, 11, 26, 9));
  await f.hitQuota('codex', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  expect(f.roster()).toContain('- opus：Claude Code，模型 跟账号默认，可用');
  expect((await f.dispatch({ worker: 'codex' })).text).toContain('可以换 flash，');
  const done = await f.dispatch({ worker: 'opus' });
  f.ledger.db.prepare("UPDATE assignments SET status='completed',started_at=? WHERE id=?").run(at(2026, 11, 26, 9, 30).toISOString(), f.assigned(done.ticket_id).id);
  expect(await f.dispatch({ worker: 'codex' }) as unknown as { reason: string }).toMatchObject({ code: 'worker_blocked', reason: expect.stringContaining('现在能派的：opus') });
});
