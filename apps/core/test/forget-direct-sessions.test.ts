import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { convThread, insertConv } from '../src/conversations/store.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const dirs: string[] = [];
const tmp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// 假 HOME 下 Claude 的会话文件：项目目录名是工作目录真实路径把非字母数字换成 -。
const claudeFile = (home: string, cwd: string, id: string) => join(home, '.claude', 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
const put = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

async function setup() {
  const home = tmp('yuan-forget-direct-home-');
  const f = forgetFixture();
  const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, home });
  const at = new Date().toISOString();
  const direct = (cwd: string, session: string) => {
    const c = insertConv(f.ledger.db, { kind: 'agent', parent: null, agent: 'claude', cwd, at });
    f.ledger.db.prepare('UPDATE conversations SET session_id=? WHERE id=?').run(session, c.id);
    return c;
  };
  const session = (id: string) => (f.ledger.db.prepare('SELECT session_id FROM conversations WHERE id=?').get(id) as { session_id: string | null }).session_id;
  // 预览要在建好对话之后做：范围按那时的流水算。
  const forget = async () => { const { proposal } = await f.propose(); await writer.forget(f.confirmation(proposal.id, proposal.digest), proposal); return proposal; };
  return { f, home, forget, at, direct, session };
}

it('直连 Claude 对话的会话文件：含要忘的词或那条对话里有要忘的话就删文件、清会话号；无关的对话不动', async () => {
  const { f, home, forget, direct, session } = await setup();
  const cwds = [tmp('yuan-forget-cwd-'), tmp('yuan-forget-cwd-'), tmp('yuan-forget-cwd-')] as [string, string, string];
  const byBytes = direct(cwds[0], 'cl-bytes'), byScope = direct(cwds[1], 'cl-scope'), keep = direct(cwds[2], 'cl-keep');
  put(claudeFile(home, cwds[0], 'cl-bytes'), '聊过外贸');
  put(claudeFile(home, cwds[1], 'cl-scope'), '没有关键词的会话');
  put(claudeFile(home, cwds[2], 'cl-keep'), '聊跑步');
  // 这条对话里主人说过要忘的话：会话文件里没出现词也算在范围里。
  const said = f.writer.user('外贸的事你怎么看', convThread(byScope.id), 'web', byScope.id); f.ledger.recordUser(said);
  expect((await forget()).scope.event_ids).toContain(said.event_id);

  expect(existsSync(claudeFile(home, cwds[0], 'cl-bytes'))).toBe(false);
  expect(session(byBytes.id)).toBeNull();
  expect(existsSync(claudeFile(home, cwds[1], 'cl-scope'))).toBe(false);
  expect(session(byScope.id)).toBeNull();
  expect(existsSync(claudeFile(home, cwds[2], 'cl-keep'))).toBe(true);
  expect(session(keep.id)).toBe('cl-keep');
});

it('直连旁聊自己没有文件夹：按它挂着的直连对话的文件夹找到会话文件并删', async () => {
  const { f, home, forget, at, direct, session } = await setup();
  const cwd = tmp('yuan-forget-cwd-');
  const parent = direct(cwd, 'cl-parent');
  const side = insertConv(f.ledger.db, { kind: 'side', parent: parent.id, at });
  f.ledger.db.prepare('UPDATE conversations SET session_id=? WHERE id=?').run('cl-side', side.id);
  put(claudeFile(home, cwd, 'cl-side'), '旁聊里聊过外贸');
  put(claudeFile(home, cwd, 'cl-parent'), '聊跑步');
  await forget();

  expect(existsSync(claudeFile(home, cwd, 'cl-side'))).toBe(false);
  expect(session(side.id)).toBeNull();
  expect(existsSync(claudeFile(home, cwd, 'cl-parent'))).toBe(true);
  expect(session(parent.id)).toBe('cl-parent');
});
