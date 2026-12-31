import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { clipTools, pruneResults, resultsDir, saveResult } from '../src/agent/clip.ts';
import { dataBlock } from '../src/agent/data.ts';
import { replayTools } from '../src/agent/replay-tools.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { dailyRetention } from '../src/ledger/retention.ts';
import { createBackup } from '../src/ops/backup.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
const open: Ledger[] = [];
afterEach(() => { for (const l of open.splice(0)) l.close(); });

const tmp = () => mkdtempSync(join(tmpdir(), 'yuan-clip-'));
const tool = (name: string, text: string): YuanTool => ({ name, label: name, description: '', parameters: { type: 'object' },
  execute: async () => ({ content: [{ type: 'text' as const, text }], details: {} }) });
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? '').join('');
const run = async (dataDir: string, name: string, text: string, args: object = {}) => {
  const [t] = clipTools([tool(name, text)], { dataDir, turnId: 'turn-1' });
  return textOf(await (t as YuanTool).execute('1', args as never));
};
const savedPath = (short: string) => /存在 (\S+?\.txt)/.exec(short)?.[1] as string;
const count = (s: string, part: string) => s.split(part).length - 1;
const LINES = Array.from({ length: 2_000 }, (_, i) => `行${String(i + 1).padStart(5, '0')} 输出内容`).join('\n');

it('命令输出超过 8 千字：留头尾，数据包标签成对，全文文件和原文一致', async () => {
  const dir = tmp();
  const full = dataBlock('tool_result', LINES);
  const short = await run(dir, 'bash', full);
  expect(short.length).toBeLessThan(9_000);
  expect(short).toContain('行00001 ');
  expect(short).toContain('行02000 ');
  expect(short).not.toContain('行01000 ');
  expect(short).toMatch(/中间省了 \d+ 字/);
  expect(count(short, '<yuan_data')).toBe(1);
  expect(count(short, '</yuan_data>')).toBe(1);
  expect(short.startsWith('<yuan_data kind="tool_result">\n')).toBe(true);
  expect(short.endsWith('\n</yuan_data>')).toBe(true);
  const path = savedPath(short);
  expect(path.startsWith(resultsDir(dir))).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(full);
});

it('短的原样，不落盘', async () => {
  const dir = tmp();
  const full = dataBlock('tool_result', '很短');
  expect(await run(dir, 'bash', full)).toBe(full);
  expect(existsSync(resultsDir(dir))).toBe(false);
});

it('技能、记忆、读网页的结果再长也不截', async () => {
  const dir = tmp();
  for (const name of ['skill', 'read_memory', 'recall', 'web_fetch']) expect(await run(dir, name, LINES), name).toBe(LINES);
  expect(existsSync(resultsDir(dir))).toBe(false);
});

it('读文件超过 2 万字：不另存，写明接着读的 offset，接上不丢行', async () => {
  const dir = tmp();
  const short = await run(dir, 'read_file', LINES, { path: '/w/big.log', offset: 101 });
  const next = Number(/接着读 offset=(\d+)/.exec(short)?.[1]);
  const kept = short.slice(0, short.lastIndexOf('\n\n'));
  expect(kept.length).toBeLessThanOrEqual(20_000);
  expect(next).toBe(101 + kept.split('\n').length);
  expect(LINES.startsWith(`${kept}\n`)).toBe(true);
  expect(existsSync(resultsDir(dir))).toBe(false);
  expect(await run(dir, 'read_file', '一小段', { path: '/w/a' })).toBe('一小段');
});

it('账本里记的仍是全文，模型拿到的是短的', async () => {
  const dir = tmp();
  const ledger = new Ledger(dir); open.push(ledger);
  const full = dataBlock('tool_result', LINES);
  const [t] = clipTools(replayTools(ledger.db, 'turn-1', [tool('bash', full)], () => ({})), { dataDir: dir, turnId: 'turn-1' });
  const short = textOf(await (t as YuanTool).execute('1', { command: 'x' } as never));
  expect(short.length).toBeLessThan(9_000);
  const row = ledger.db.prepare('SELECT result FROM brain_tool_calls').get() as { result: string };
  expect(textOf((JSON.parse(row.result) as { output: { content: { type: string; text?: string }[] } }).output)).toBe(full);
});

it('存下的全文过 7 天清掉，每天那趟清理记一条', () => {
  const dir = tmp();
  const ledger = new Ledger(dir); open.push(ledger);
  const now = new Date('2026-12-23T04:00:00.000Z');
  const age = (path: string, days: number) => { const at = new Date(now.getTime() - days * 86_400_000); utimesSync(path, at, at); };
  const old = saveResult(dir, 'turn-1', 'bash', '旧'); age(old, 7.1);
  const fresh = saveResult(dir, 'turn-1', 'bash', '新'); age(fresh, 6.9);
  expect(fresh).not.toBe(old);
  const entries: object[] = [];
  createBackup({ dataDir: dir, timezone: 'Asia/Shanghai', reason: 'daily', now, db: ledger.db });
  dailyRetention({ ledger, dataDir: dir, timezone: 'Asia/Shanghai', now: () => now, log: (e) => entries.push(e) })();
  expect(existsSync(old)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(entries).toContainEqual({ type: 'retention', table: 'results', removed: 1 });
  expect(pruneResults(dir, now)).toBe(0);
});

it.skipIf(!filterAvailable)('忘掉一个词：含它的结果文件一起删，词里带 & < > 也删得到', async () => {
  const f = forgetFixture();
  const plain = saveResult(f.dataDir, 'turn-1', 'bash', dataBlock('tool_result', '公司做外贸'));
  const marked = saveResult(f.dataDir, 'turn-1', 'bash', dataBlock('tool_result', '客户是 A&B<C>'));
  const other = saveResult(f.dataDir, 'turn-1', 'bash', dataBlock('tool_result', '跑步记录'));
  const { proposal } = await f.propose(['外贸', 'A&B<C>']);
  expect(f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal)).toMatchObject({ ok: true });
  expect(existsSync(plain)).toBe(false);
  expect(existsSync(marked)).toBe(false);
  expect(readFileSync(other, 'utf8')).toContain('跑步记录');
});
