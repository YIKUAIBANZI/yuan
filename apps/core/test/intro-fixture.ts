// 初识测试共用：隔离的数据目录和假 HOME、假大脑链、可以手工收尾的票。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntroStreamEvent } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { initDataDir } from '../src/init.ts';
import { Intro, type IntroDeps } from '../src/intro/run.ts';
import { testWorkers } from './helpers.ts';
import { codexHome } from '../src/workers/codex.ts';
import { present } from './helpers.ts';
import { Tickets } from '../src/ledger/tickets.ts';

export const encode = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-');
export const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
export const jsonl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

export type Accepted = { source: string; scheduleName: string; text: string };
export type Rig = ReturnType<typeof rig>;

export function rig(opts: { order?: string[]; mcp?: IntroDeps['mcp']; pick?: { model?: string; effort?: string } | undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yt-intro-'));
  const dataDir = join(root, 'yuan-data'); const home = join(root, 'home'); mkdirSync(home); initDataDir(dataDir);
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' }); writer.ensureMemoryRepo();
  mkdirSync(codexHome(dataDir), { recursive: true }); writeFileSync(join(codexHome(dataDir), 'auth.json'), '{}');
  const workers = testWorkers({
    'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath },
    codex: { adapter: 'codex-acp', executable: 'bundled' },
    'api-model-x': { adapter: 'yuan-agent', executable: 'bundled', model: 'api-model-x' },
  });
  const accepted: Accepted[] = []; const events: IntroStreamEvent[] = []; const updated: string[] = [];
  const state = { order: opts.order ?? ['claude', 'codex'], pick: opts.pick };
  const chain = { chain: () => state.order as never, brainPick: () => state.pick as never, pick: () => undefined as never };
  const intro = new Intro({ ledger, writer, dataDir, home, timezone: 'Asia/Shanghai', deviceId: 'mac', workers,
    status: { env: { HOME: dataDir }, apiModels: () => [{ id: 'api-model-x', label: 'x', spec: {} }] as never },
    chain: chain as never, mcp: opts.mcp ?? (() => undefined),
    accept: (i) => { accepted.push(i as Accepted); }, updated: (id) => { updated.push(id); }, wake() {}, emit: (e) => { events.push(e); } });
  const run = () => ledger.db.prepare('SELECT * FROM intro_runs ORDER BY rowid DESC LIMIT 1').get() as { id: string; status: string; ticket_id: string | null; sources: string; learned_id: number | null };
  const waitFor = async (fn: () => boolean, ms = 15_000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('等超时'); await new Promise((r) => setTimeout(r, 10)); } };
  /** 手工收尾：把票置为 ended，再由测试自己放 result.json。 */
  const ticketDir = () => (JSON.parse(present(new Tickets(ledger).get(run().ticket_id as string)).mandate) as { task_dir: string }).task_dir;
  const end = (outcome: string) => { ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, run().ticket_id); };
  const materials = () => (JSON.parse(readFileSync(join(ticketDir(), '.intro.json'), 'utf8')) as { materials: { id: string; source: string; owner: boolean; text: string; before?: string }[] }).materials;
  const result = (r: unknown) => writeFileSync(join(ticketDir(), 'result.json'), JSON.stringify(r));
  const cleanup = () => { ledger.close(); rmSync(root, { recursive: true, force: true }); };
  return { root, dataDir, home, ledger, writer, workers, intro, accepted, events, updated, state, run, waitFor, ticketDir, end, materials, result, cleanup };
}

export function claudeSession(home: string, project: string, name: string, rows: unknown[]) {
  const dir = join(home, '.claude', 'projects', encode(project)); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.jsonl`), jsonl(rows));
}
export const said = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'user', timestamp: ago(1), cwd: '/work/app', message: { role: 'user', content: text }, ...extra });
export const aiSaid = (text: string, id = 'm1') => ({ type: 'assistant', timestamp: ago(1), message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
