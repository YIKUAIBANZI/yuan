import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { git } from '../src/workers/worktree.ts';
import { present, testConfig } from './helpers.ts';

// dispatch_task 的 asked：主人这次亲口说了要推、要合并，派活时就记进任务授权；没说或对不上就照老规矩。
let dir: string; let repo: string; let ledger: Ledger; let writer: MemoryWriter;
let workers: ReturnType<typeof loadWorkers>;
const quiet = { kick() {} } as unknown as YuanApi;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-dispatch-asked-')));
  const config = testConfig(dir, 'http://fake.invalid');
  ledger = new Ledger(dir);
  writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: config.timezone });
  repo = join(dir, 'x'); mkdirSync(repo); git(repo, ['init']);
  git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  workers = loadWorkers(join(dir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } };
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const hear = (text: string) => acceptInput({ writer, ledger, yuan: quiet }, { source: 'chat', via: 'web', text });
async function dispatch(owner: string, args: object) {
  const said = hear(owner);
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: dir, deviceId: 'mac', turnId: `turn-${said.event_id}`, threadId: 'main', wake: () => {}, updated: () => {} })[0]);
  return (await tool.execute('call', { title: 'x', goal: 'g', repo, ...args })).details as { ok: boolean; code?: string; ticket_id?: string; needs_approval?: string[]; text?: string };
}
const mandate = (id: string) => JSON.parse(present(new Tickets(ledger).get(id)).mandate) as { preapproved?: string[]; push_remote?: string; floor_allowed?: string[]; asked?: string; forbidden: string[]; needs_approval?: string[] };

describe('asked 对不上', () => {
  it('主人没说过这句：拒绝，不建任务', async () => {
    const r = await dispatch('帮我改一下 README', { actions: ['push'], asked: '推到 GitHub 上' });
    expect(r).toMatchObject({ ok: false, code: 'asked_not_found' });
    expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get()).toEqual({ n: 0 });
  });

  it('没带 asked：推送照旧要等审批，没有预批也没有放行', async () => {
    const r = await dispatch('把 demo 推到 GitHub 上', { actions: ['push', 'merge'] });
    expect(r.ok).toBe(true);
    const m = mandate(r.ticket_id ?? '');
    expect(m.preapproved).toBeUndefined();
    expect(m.floor_allowed).toBeUndefined();
    expect(m.asked).toBeUndefined();
    expect(m.forbidden).toEqual(expect.arrayContaining(['push', 'merge']));
    expect(m.needs_approval).toEqual(expect.arrayContaining(['push', 'merge']));
  });
});

describe('asked 对上了', () => {
  it('push：记预批和远端，不再等审批；原话进授权和回给元的话', async () => {
    const r = await dispatch('做完把 demo 推到 GitHub 上', { actions: ['push'], asked: '推到 GitHub 上' });
    expect(r.ok).toBe(true);
    const m = mandate(r.ticket_id ?? '');
    expect(m).toMatchObject({ preapproved: ['push'], push_remote: 'origin', asked: '推到 GitHub 上' });
    expect(m.floor_allowed).toBeUndefined();
    expect(r.text).toContain('核实通过后 core 自动推送');
    expect(r.text).toContain('主人说过：「推到 GitHub 上」');
    expect(r.text).not.toContain('这些动作要等你处理');
  });

  it('merge：工人能直接合并，名单里有 merge、forbidden 里没有；push 仍留在 forbidden', async () => {
    const r = await dispatch('做完合并到 main 分支', { actions: ['merge'], asked: '合并到 main 分支' });
    expect(r.ok).toBe(true);
    const m = mandate(r.ticket_id ?? '');
    expect(m.floor_allowed).toEqual(['merge']);
    expect(m.forbidden).not.toContain('merge');
    expect(m.forbidden).toContain('push');
    expect(m.preapproved).toBeUndefined();
    expect(r.text).toContain('工人能直接');
  });

  it('只对声明了的动作生效：说了合并但没声明动作，不放行任何地板动作', async () => {
    const r = await dispatch('做完合并到 main 分支', { asked: '合并到 main 分支' });
    expect(r.ok).toBe(true);
    const m = mandate(r.ticket_id ?? '');
    expect(m.floor_allowed).toBeUndefined();
    expect(m.forbidden).toContain('merge');
  });

  it('不碰仓库的任务也一样：外发消息主人说过，就放行', async () => {
    const r = await dispatch('调研完把结果发邮件给我', { repo: undefined, actions: ['external_send'], asked: '把结果发邮件给我' });
    expect(r.ok).toBe(true);
    const m = mandate(r.ticket_id ?? '');
    expect(m.floor_allowed).toEqual(['external_send']);
    expect(m.forbidden).not.toContain('external_send');
  });
});
