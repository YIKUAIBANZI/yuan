// 没仓库的任务：派工建目录、记 Mandate 和来话渠道；工人的权限按元自己的手判。
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Via } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { resolveHands } from '../src/agent/hands/paths.ts';
import { classifyDenied, plainPermissionPolicy } from '../src/workers/permission-policy.ts';
import { testConfig, present, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
type Dispatched = { ok: boolean; code?: string; ticket_id: string; task_dir?: string; text: string };

function fixture(via?: Via) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-plain-'))); initDataDir(d);
  const ledger = new Ledger(d);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const dispatch = async (args: Record<string, unknown>, turnId = 'turn-1') => {
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId, threadId: 'thr-main', ...(via && { via: () => via }), wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
    return (await tool.execute('call', args)).details as Dispatched;
  };
  const ticket = (id: string) => present(ledger.db.prepare('SELECT mandate,origin_via FROM tickets WHERE id=?').get(id) as { mandate: string; origin_via: string } | undefined);
  const tasks = join(d, 'workspace/tasks');
  return { d, ledger, dispatch, ticket, tasks, dirs: () => readdirSync(tasks).sort() };
}

it('不给 repo 时建任务目录，Mandate 记 task_dir，回给元的话带目录', async () => {
  const f = fixture('telegram');
  const r = await f.dispatch({ title: '插话机制调研', goal: '写成文档' });
  expect(r.ok).toBe(true);
  expect(r.task_dir).toBe(join(f.tasks, '插话机制调研'));
  expect(r.text).toContain(`工人在 ${join(f.tasks, '插话机制调研')} 里做`);
  const t = f.ticket(r.ticket_id);
  expect(JSON.parse(t.mandate)).toMatchObject({ repo: null, task_dir: r.task_dir, completion: [] });
  expect(t.origin_via).toBe('telegram');
});

it('目录名按标题清洗：非法字符换成横线、去首尾点和空格、截 40 字、清空了叫「任务」、重名加后缀', async () => {
  const f = fixture();
  await f.dispatch({ title: ' a/b:c*d?.  ', goal: 'g' }, 't1');
  await f.dispatch({ title: '...', goal: 'g' }, 't2');
  await f.dispatch({ title: '长'.repeat(50), goal: 'g' }, 't3');
  const first = await f.dispatch({ title: '插话机制调研', goal: 'g' }, 't4');
  await f.dispatch({ title: '插话机制调研', goal: 'g', apart_from: [first.ticket_id] }, 't5');
  expect(f.dirs()).toEqual(['a-b-c-d-', '任务', '插话机制调研', '插话机制调研-2', '长'.repeat(40)].sort());
});

it('没传 via 时来话渠道记 web', async () => {
  const f = fixture();
  const r = await f.dispatch({ title: '看板来的', goal: 'g' });
  expect(f.ticket(r.ticket_id).origin_via).toBe('web');
});

it('没仓库却传 paths 或 completion：repo_only 拒绝，不建目录', async () => {
  const f = fixture();
  expect(await f.dispatch({ title: 'x', goal: 'g', paths: ['a.md'] }, 't1')).toMatchObject({ ok: false, code: 'repo_only' });
  expect(await f.dispatch({ title: 'x', goal: 'g', completion: ['new_commit'] }, 't2')).toMatchObject({ ok: false, code: 'repo_only' });
  expect(f.ledger.db.prepare('SELECT COUNT(*) n FROM tickets').get()).toEqual({ n: 0 });
  mkdirSync(f.tasks, { recursive: true }); expect(f.dirs()).toEqual([]);
});

it('同一轮重放不再建目录，返回同一张票', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '重放', goal: 'g' });
  const b = await f.dispatch({ title: '重放', goal: 'g' });
  expect(b.ticket_id).toBe(a.ticket_id);
  expect(b.task_dir).toBe(a.task_dir);
  expect(f.dirs()).toEqual(['重放']);
});

it('工人权限：读元能读的、写只在任务目录和 TMPDIR、推送拦下等批', () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-plain-perm-'))); cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  const home = join(d, 'home'); const dataDir = join(d, 'data');
  mkdirSync(join(home, 'Desktop'), { recursive: true }); mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  writeFileSync(join(home, 'Desktop/notes.md'), 'n'); writeFileSync(join(home, 'Desktop/.env'), 'K=V'); writeFileSync(join(dataDir, 'secrets/telegram'), 's');
  const hands = resolveHands(dataDir, testConfig(dataDir, 'http://127.0.0.1:1'), home);
  const taskDir = join(dataDir, 'workspace/tasks/t'); const tmp = join(d, 'tmp'); mkdirSync(taskDir, { recursive: true }); mkdirSync(tmp);
  const allow = (name: string, rawInput: Record<string, unknown>) => plainPermissionPolicy({ toolCall: { name, rawInput } }, { hands, taskDir, tmp }).allow;
  expect(allow('Read', { file_path: join(home, 'Desktop/notes.md') })).toBe(true);
  expect(allow('Read', { file_path: join(home, 'Desktop/.env') })).toBe(false);
  expect(allow('Read', { file_path: join(dataDir, 'secrets/telegram') })).toBe(false);
  expect(allow('Write', { file_path: join(taskDir, 'out.md') })).toBe(true);
  expect(allow('Write', { file_path: 'rel/out.md' })).toBe(true);
  expect(allow('Write', { file_path: join(tmp, 'scratch') })).toBe(true);
  expect(allow('Write', { file_path: join(dataDir, 'workspace/other.md') })).toBe(false);
  expect(allow('Edit', { file_path: join(home, 'Desktop/notes.md') })).toBe(false);
  expect(allow('SandboxNetworkAccess', { host: 'example.com' })).toBe(true);
  expect(allow('Bash', { command: 'curl -s https://example.com' })).toBe(true);
  const push = { toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } };
  expect(plainPermissionPolicy(push, { hands, taskDir, tmp }).allow).toBe(false);
  expect(classifyDenied(push)).toBe('push');
});
