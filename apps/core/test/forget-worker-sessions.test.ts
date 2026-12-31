import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryWriter } from '../src/memory/writer.ts';
import { forgetPreview } from '../src/memory/forget.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { agentSessionFile } from '../src/workers/agent-sessions.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const dirs: string[] = [];
const tmp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); dirs.push(d); return d; };
const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const projectName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

async function setup(home?: string) {
  const f = forgetFixture();
  const calls: [string, string][] = [];
  const deleteCodexThread = (h: string, id: string) => {
    calls.push([h, id]);
    for (const e of readdirRollouts(h)) if (e.endsWith(`-${id}.jsonl`)) unlinkSync(e);
  };
  const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, ...(home && { home, deleteCodexThread }) });
  const { proposal } = await f.propose();
  const tickets = new Tickets(f.ledger);
  let n = 0;
  // 标题和目标都不带关键词、没有来源事件：只有会话内容含词时才该被删。
  const neutral = () => tickets.dispatch(`dispatch-neutral-${++n}`, { title: '普通任务', goal: '普通目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const bind = (ticketId: string, externalId: string, cwd?: string) =>
    f.ledger.db.prepare('UPDATE sessions SET external_id=?, cwd=? WHERE id=(SELECT session_id FROM assignments WHERE ticket_id=?)').run(externalId, cwd ?? null, ticketId);
  const externalId = (ticketId: string) =>
    (f.ledger.db.prepare('SELECT s.external_id AS id FROM sessions s JOIN assignments a ON a.session_id=s.id WHERE a.ticket_id=?').get(ticketId) as { id: string | null }).id;
  return { f, writer, proposal, confirmation: f.confirmation(proposal.id, proposal.digest), calls, neutral, bind, externalId };
}
function readdirRollouts(home: string): string[] {
  const root = join(home, '.yuan-codex/sessions');
  return existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)) : [];
}
const rollout = (home: string, id: string) => join(home, '.yuan-codex/sessions/2026/12/01', `rollout-2026-12-01T10-00-00-${id}.jsonl`);
const claudeFile = (home: string, cwd: string, id: string) => join(home, '.claude/projects', projectName(cwd), `${id}.jsonl`);

it('Codex 会话含被忘掉的词：调一次 deleteCodexThread，会话号清空；不含词的任务会话留着', async () => {
  const home = tmp('yuan-forget-home-');
  const { f, writer, proposal, confirmation, calls, neutral, bind, externalId } = await setup(home);
  const hit = neutral(), keep = neutral();
  bind(hit.id, 'cdx-hit'); bind(keep.id, 'cdx-keep');
  put(rollout(home, 'cdx-hit'), '聊过外贸'); put(rollout(home, 'cdx-keep'), '聊跑步');
  await writer.forget(confirmation, proposal);
  expect(calls).toEqual([[home, 'cdx-hit']]);
  expect(externalId(hit.id)).toBeNull();
  expect(existsSync(rollout(home, 'cdx-hit'))).toBe(false);
  expect(externalId(keep.id)).toBe('cdx-keep');
  expect(existsSync(rollout(home, 'cdx-keep'))).toBe(true);
  expect(externalId(f.ticket.id)).toBeNull();
});

it('Claude 会话含词的删文件并清会话号，不含词的留着', async () => {
  const home = tmp('yuan-forget-home-');
  const { writer, proposal, confirmation, neutral, bind, externalId } = await setup(home);
  const cwd = tmp('yuan-forget-cwd-'), cwd2 = tmp('yuan-forget-cwd-');
  const hit = neutral(), keep = neutral();
  bind(hit.id, 'cl-hit', cwd); bind(keep.id, 'cl-keep', cwd2);
  const real = (d: string) => realpathSync(d);
  put(claudeFile(home, real(cwd), 'cl-hit'), '聊过外贸'); put(claudeFile(home, real(cwd2), 'cl-keep'), '聊跑步');
  await writer.forget(confirmation, proposal);
  expect(existsSync(claudeFile(home, real(cwd), 'cl-hit'))).toBe(false);
  expect(externalId(hit.id)).toBeNull();
  expect(existsSync(claudeFile(home, real(cwd2), 'cl-keep'))).toBe(true);
  expect(externalId(keep.id)).toBe('cl-keep');
});

it('Claude 会话的工作目录已经不在了：按库里存的路径照样找到并删掉', async () => {
  const home = tmp('yuan-forget-home-');
  const { writer, proposal, confirmation, neutral, bind, externalId } = await setup(home);
  const cwd = join(tmp('yuan-forget-cwd-'), 'gone');
  const hit = neutral();
  bind(hit.id, 'cl-gone', cwd);
  put(claudeFile(home, cwd, 'cl-gone'), '聊过外贸');
  await writer.forget(confirmation, proposal);
  expect(existsSync(claudeFile(home, cwd, 'cl-gone'))).toBe(false);
  expect(externalId(hit.id)).toBeNull();
});

it('yuan-agent 会话：含词的删；不含词但任务委托被撤回的也删；其余留着', async () => {
  const { f, writer, proposal, confirmation, neutral, bind, externalId } = await setup();
  const hit = neutral(), keep = neutral();
  bind(hit.id, 'ya-hit'); bind(keep.id, 'ya-keep'); bind(f.ticket.id, 'ya-mandate');
  put(agentSessionFile(f.dataDir, 'ya-hit'), '{"m":"聊过外贸"}'); put(agentSessionFile(f.dataDir, 'ya-keep'), '{"m":"聊跑步"}'); put(agentSessionFile(f.dataDir, 'ya-mandate'), '{"m":"没有关键词"}');
  await writer.forget(confirmation, proposal);
  expect(existsSync(agentSessionFile(f.dataDir, 'ya-hit'))).toBe(false); expect(externalId(hit.id)).toBeNull();
  expect(existsSync(agentSessionFile(f.dataDir, 'ya-mandate'))).toBe(false); expect(externalId(f.ticket.id)).toBeNull();
  expect(existsSync(agentSessionFile(f.dataDir, 'ya-keep'))).toBe(true); expect(externalId(keep.id)).toBe('ya-keep');
});

it('没传 home：Codex 和 Claude 的文件不动、不调删除；yuan-agent 的文件照样删', async () => {
  const home = tmp('yuan-forget-home-');
  const { f, writer, proposal, confirmation, calls, neutral, bind } = await setup();
  const cwd = tmp('yuan-forget-cwd-');
  const cx = neutral(), cl = neutral(), ya = neutral();
  bind(cx.id, 'cdx-1'); bind(cl.id, 'cl-1', cwd); bind(ya.id, 'ya-1');
  const real = realpathSync(cwd);
  put(rollout(home, 'cdx-1'), '外贸'); put(claudeFile(home, real, 'cl-1'), '外贸'); put(agentSessionFile(f.dataDir, 'ya-1'), '外贸');
  await writer.forget(confirmation, proposal);
  expect(calls).toEqual([]);
  expect(existsSync(rollout(home, 'cdx-1'))).toBe(true);
  expect(existsSync(claudeFile(home, real, 'cl-1'))).toBe(true);
  expect(existsSync(agentSessionFile(f.dataDir, 'ya-1'))).toBe(false);
});

it('预览的边界说明工人会话整个删、任务不能继续、工人产出的文件和提交不删', async () => {
  const { proposal } = await setup();
  const { boundary } = forgetPreview(proposal);
  expect(boundary).toContain('工人会话');
  expect(boundary).toContain('不删');
});
