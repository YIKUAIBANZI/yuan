// 派活时工人由元挑；元没挑，core 按主人排的次序取第一个能派（装了、登录了、额度没被挡）的。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerQuota } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { quotaUntil } from '../src/workers/quota.ts';
import { initDataDir } from '../src/init.ts';
import { codexHome } from '../src/workers/codex.ts';
import { present, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const fn of cleanup.splice(0).reverse()) fn(); });
type Dispatched = { ok: boolean; ticket_id: string; worker: string; task_dir?: string; text: string };
const quota = (reset_text: string | null): WorkerQuota => ({ raw: 'r', reset_text, message: 'm' });
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi);

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-pick-'))); initDataDir(d);
  const ledger = new Ledger(d);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ opus: { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } });
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  // 临时目录当 home，放一份 Codex 登录凭据：两个工人都算能派。
  mkdirSync(codexHome(d), { recursive: true }); writeFileSync(join(codexHome(d), 'auth.json'), '{}');
  let turns = 0;
  const tool = () => present(taskTools({ status: { env: { HOME: d }, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++turns}`, threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
  const dispatch = async (args: Record<string, unknown> = {}) => (await tool().execute('call', { title: '调研', goal: '写成文档', ...args })).details as Dispatched;
  const assigned = (ticketId: string) => present(ledger.db.prepare('SELECT id,worker FROM assignments WHERE ticket_id=?').get(ticketId) as { id: string; worker: string } | undefined);
  // 给某个工人记一条额度事件：挂在它名下的一张票上，时间由测试定。
  const hitQuota = async (worker: string, q: WorkerQuota, when: Date) => {
    const r = await dispatch({ worker });
    ledger.db.prepare("INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,'worker_quota',?,?)").run(assigned(r.ticket_id).id, JSON.stringify(q), when.toISOString());
  };
  return { tool, dispatch, assigned, hitQuota };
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

it('元点名的工人照用，哪怕它额度被挡', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  await f.hitQuota('codex', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  const r = await f.dispatch({ worker: 'codex' });
  expect(r.worker).toBe('codex');
  expect(f.assigned(r.ticket_id).worker).toBe('codex');
  expect(await f.dispatch({ worker: 'nobody' })).toMatchObject({ ok: false, code: 'worker_unknown' });
});

it('工具说明每轮列出每个工人的名字、哪家、模型和额度', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at(2026, 11, 26, 10));
  const f = fixture();
  expect(f.tool().description).toContain('- opus：Claude Code，模型 跟账号默认，可用');
  expect(f.tool().description).toContain('- codex：Codex，模型 跟账号默认，可用');
  await f.hitQuota('opus', quota('Nov 26 at 3pm'), at(2026, 11, 26, 9));
  await f.hitQuota('codex', quota('Nov 27th, 2026 8:05 AM'), at(2026, 11, 26, 9));
  expect(f.tool().description).toContain('- opus：Claude Code，模型 跟账号默认，额度用完，约 15:00 恢复');
  expect(f.tool().description).toContain('- codex：Codex，模型 跟账号默认，额度用完，约 11月27日 08:05 恢复');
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
  const lines = f.tool().description;
  expect(lines).toContain('- opus：Claude Code，模型 跟账号默认，可用，手上 1 件；擅长：一般的写代码、改代码、写文档');
  expect(lines).toContain('- codex：Codex，模型 跟账号默认，可用，手上 1 件；擅长：写代码，和 Claude 互相复核');
});

