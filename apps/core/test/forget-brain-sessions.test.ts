import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { MemoryWriter } from '../src/memory/writer.ts';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { turnMessage } from '../src/agent/brain/cli.ts';
import type { BrainTurnInput } from '../src/agent/brain/types.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const fakeClaude = fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url));
const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const projectDir = (home: string, cwd: string) => join(home, '.claude', 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));

// 夹具自带的 writer 没传大脑相关选项：同一个数据目录再建一个带选项的。
async function setup(home?: string, closeBrains?: () => Promise<void>) {
  const f = forgetFixture();
  const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, ...(home && { home }), ...(closeBrains && { closeBrains }) });
  const { proposal } = await f.propose();
  return { f, writer, proposal, confirmation: f.confirmation(proposal.id, proposal.digest) };
}
const insertSessions = (db: import('better-sqlite3').Database) => {
  for (const [brain, channel] of [['claude', 'web'], ['codex', 'web'], ['pi', 'web'], ['foo-acp', 'web']])
    db.prepare("INSERT INTO brain_sessions(brain, channel, session_id, updated_at) VALUES(?,?,?, '2026-11-07')").run(brain, channel, 's-' + brain);
};

it('forget 清空 brain_sessions，删 pi 和 Codex 的会话文件，留下登录凭证和 config.toml', async () => {
  const { f, writer, proposal, confirmation } = await setup();
  insertSessions(f.ledger.db);
  const brain = join(f.dataDir, 'brain');
  put(join(brain, 'pi/web/sessions/a.jsonl'), '外贸'); put(join(brain, 'pi/web/other.txt'), '留着');
  put(join(brain, 'codex-home/sessions/2026/11/07/rollout-1.jsonl'), '外贸'); put(join(brain, 'codex-home/history.jsonl'), '外贸');
  put(join(brain, 'codex-home/auth.json'), '{"k":1}'); put(join(brain, 'codex-home/config.toml'), 'model = "x"');
  await writer.forget(confirmation, proposal);
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM brain_sessions').get()).toEqual({ n: 0 });
  expect(existsSync(join(brain, 'pi/web/sessions'))).toBe(false); expect(existsSync(join(brain, 'pi/web/other.txt'))).toBe(true);
  expect(existsSync(join(brain, 'codex-home/sessions'))).toBe(false); expect(existsSync(join(brain, 'codex-home/history.jsonl'))).toBe(false);
  expect(readFileSync(join(brain, 'codex-home/auth.json'), 'utf8')).toBe('{"k":1}');
  expect(readFileSync(join(brain, 'codex-home/config.toml'), 'utf8')).toBe('model = "x"');
});
it('传了 home：删按 cwd 算出的 Claude 会话目录（原生和 ACP），不相干的目录原样还在', async () => {
  const home = mkdtempSync(join(tmpdir(), 'yuan-forget-home-'));
  const { f, writer, proposal, confirmation } = await setup(home);
  const cwds = ['claude', 'claude-acp'].map(n => { const d = join(f.dataDir, 'brain', n, 'web'); mkdirSync(d, { recursive: true }); return d; });
  for (const cwd of cwds) put(join(projectDir(home, cwd), 's.jsonl'), '外贸');
  put(join(home, '.claude/projects/-Users-someone-else/s.jsonl'), '不相干');
  await writer.forget(confirmation, proposal);
  for (const cwd of cwds) expect(existsSync(projectDir(home, cwd))).toBe(false);
  expect(readFileSync(join(home, '.claude/projects/-Users-someone-else/s.jsonl'), 'utf8')).toBe('不相干');
});
it('没传 home：临时 HOME 下的会话目录不动', async () => {
  const home = mkdtempSync(join(tmpdir(), 'yuan-forget-home-'));
  const { f, writer, proposal, confirmation } = await setup();
  const cwd = join(f.dataDir, 'brain/claude/web'); mkdirSync(cwd, { recursive: true });
  put(join(projectDir(home, cwd), 's.jsonl'), '外贸');
  await writer.forget(confirmation, proposal);
  expect(existsSync(join(projectDir(home, cwd), 's.jsonl'))).toBe(true);
});
it('writer.forget 先调一次 closeBrains，且那时 brain_sessions 还没清', async () => {
  const seen: number[] = [];
  const holder: { ledger?: import('../src/ledger/db.ts').Ledger } = {};
  const { f, writer, proposal, confirmation } = await setup(undefined, async () => { seen.push((holder.ledger?.db.prepare('SELECT count(*) AS n FROM brain_sessions').get() as { n: number }).n); });
  const { ledger } = f; holder.ledger = ledger; insertSessions(ledger.db);
  await writer.forget(confirmation, proposal);
  expect(seen).toEqual([4]);
  expect(ledger.db.prepare('SELECT count(*) AS n FROM brain_sessions').get()).toEqual({ n: 0 });
});
it('forget 之后下一轮是不带 --resume 的新会话，写进 CLI 的内容里没有被忘掉的词', async () => {
  const home = mkdtempSync(join(tmpdir(), 'yuan-forget-home-'));
  const f = forgetFixture();
  const brain = new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: home }, bin: [process.execPath, fakeClaude, '--scenario=normal', '--log-dir=' + home] });
  const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, home, closeBrains: () => brain.close() });
  const input = (text: string, id: string): BrainTurnInput => ({ channel: 'web', turnId: id, prompt: { stable: '', memory: '', summary: '', turn: '背景', system: '背景' }, history: [],
    pending: [{ id, role: 'user', text, at: 1, seq: 1 }], tools: [], blockTool: () => undefined, model: 'fake-model', effort: 'low', onEvent: () => {} });
  await brain.startTurn(input('我做过外贸', 'u1')).done;
  const { proposal } = await f.propose();
  expect(f.ledger.db.prepare("SELECT count(*) AS n FROM brain_sessions WHERE brain='claude' AND channel='web'").get()).toEqual({ n: 1 });
  await writer.forget(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM brain_sessions').get()).toEqual({ n: 0 });
  const next = input('接着聊', 'u2');
  expect(turnMessage(next, undefined).fresh).toBe(true);
  await brain.startTurn(next).done;
  const lines = readFileSync(join(f.dataDir, 'brain/claude/web/fake-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv?: string[]; stdin?: string });
  const boots = lines.filter(l => l.argv); expect(boots).toHaveLength(2);
  expect(boots[1]?.argv).not.toContain('--resume');
  const last = lines.filter(l => l.stdin).at(-1)?.stdin ?? '';
  expect(last).toContain('接着聊'); expect(last).not.toContain('外贸');
  await brain.close();
});
