import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { dueJobs, runDream } from '../src/dream/run.ts';
import { doneOn, lastRun } from '../src/dream/runs.ts';
import type { DreamContext, DreamJob, DreamJobFn, DreamResult } from '../src/dream/types.ts';
import { Ledger } from '../src/ledger/db.ts';

const DAY = '2026-11-20';
let dataDir: string; let ledger: Ledger; let ctx: DreamContext;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-dream-'));
  ledger = new Ledger(dataDir);
  ctx = { dataDir, ledger, now: () => new Date(`${DAY}T20:00:00Z`), signal: new AbortController().signal, config: { timezone: 'Asia/Shanghai' }, env: {} } as unknown as DreamContext;
});
afterEach(() => { ledger.close(); });

const state = { consolidate: true, idle: true, online: true, doneToday: [] as DreamJob[] };
const runs = (job: string) => ledger.db.prepare('SELECT status,changes,to_seq,day FROM dream_runs WHERE job=?').all(job) as { status: string; changes: number; to_seq: number | null; day: string }[];
function recorder(results: Partial<Record<DreamJob, DreamResult | Error>> = {}) {
  const order: DreamJob[] = [];
  const job = (name: DreamJob): DreamJobFn => async () => {
    order.push(name);
    const r = results[name] ?? { status: 'ok', changes: 1, lines: [] };
    if (r instanceof Error) throw r;
    return r;
  };
  const registry = Object.fromEntries((['consolidate', 'taste', 'skills', 'improve', 'repo_notes'] as DreamJob[]).map((n) => [n, job(n)]));
  return { order, registry };
}
const go = (jobs: DreamJob[], registry: Partial<Record<DreamJob, DreamJobFn>>, interrupted = () => false) => runDream(jobs, ctx, registry, { day: DAY, interrupted });

it('dueJobs：不闲或离线都不跑', () => {
  expect(dueJobs({ ...state, idle: false })).toEqual([]);
  expect(dueJobs({ ...state, online: false })).toEqual([]);
});

it('dueJobs：闲且在线时按固定顺序给出五件（先改再看试用）', () => {
  expect(dueJobs(state)).toEqual(['consolidate', 'taste', 'improve', 'skills', 'repo_notes']);
});

it('dueJobs：不该整理就没有整理；今天已跑的 taste 不再出；repo_notes 跑过也照出', () => {
  expect(dueJobs({ ...state, consolidate: false })).not.toContain('consolidate');
  const jobs = dueJobs({ ...state, doneToday: ['taste', 'repo_notes'] });
  expect(jobs).not.toContain('taste');
  expect(jobs).toContain('repo_notes');
});

it('runDream 按固定顺序跑，和传进来的顺序无关；注册表里没有的跳过', async () => {
  const { order, registry } = recorder();
  delete registry.skills;
  const reports = await go(['repo_notes', 'taste', 'skills', 'consolidate'], registry);
  expect(order).toEqual(['consolidate', 'taste', 'repo_notes']);
  expect(reports.map((r) => r.job)).toEqual(['consolidate', 'taste', 'repo_notes']);
});

it('主人来了消息：正在跑的这件跑完，后面的不跑', async () => {
  const { order, registry } = recorder();
  let flag = false;
  const first = registry.consolidate as DreamJobFn;
  registry.consolidate = async (c) => { const r = await first(c); flag = true; return r; };
  await go(['consolidate', 'taste', 'skills'], registry, () => flag);
  expect(order).toEqual(['consolidate']);
});

it('一件抛错记成失败，后面的照跑', async () => {
  const { order, registry } = recorder({ taste: new Error('模型挂了') });
  const reports = await go(['taste', 'skills'], registry);
  expect(order).toEqual(['taste', 'skills']);
  expect(reports.map((r) => r.status)).toEqual(['failed', 'ok']);
  expect(runs('taste')).toMatchObject([{ status: 'failed' }]);
});

it('taste 跑完留一行，状态、改动数、读到的位置、日子都对；consolidate 不留行', async () => {
  const { registry } = recorder({ taste: { status: 'ok', changes: 2, lines: ['a'], toSeq: 42 } });
  await go(['consolidate', 'taste'], registry);
  expect(runs('taste')).toEqual([{ status: 'ok', changes: 2, to_seq: 42, day: DAY }]);
  expect(runs('consolidate')).toEqual([]);
});

it('repo_notes 没事做时不留行，做了才留', async () => {
  await go(['repo_notes'], recorder({ repo_notes: { status: 'noop', changes: 0, lines: [] } }).registry);
  expect(runs('repo_notes')).toEqual([]);
  await go(['repo_notes'], recorder({ repo_notes: { status: 'ok', changes: 1, lines: [] } }).registry);
  expect(runs('repo_notes')).toHaveLength(1);
});

it('跑过的（哪怕失败）算今天做过；lastRun 不认失败的', async () => {
  await go(['taste'], recorder({ taste: new Error('挂了') }).registry);
  expect(doneOn(ledger, DAY)).toContain('taste');
  expect(lastRun(ledger, 'taste')).toBeUndefined();
  await go(['taste'], recorder({ taste: { status: 'ok', changes: 1, lines: [], toSeq: 7 } }).registry);
  expect(lastRun(ledger, 'taste')).toMatchObject({ to_seq: 7 });
});
