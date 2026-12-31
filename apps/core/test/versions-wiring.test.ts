import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordSkillVersion, skillTools } from '../src/agent/skills.ts';
import { runRollback } from '../src/cli/channels.ts';
import { yuanCommand } from '../src/command.ts';
import { mountSkills } from '../src/http/skills.ts';
import { mountVersions } from '../src/http/versions.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Ledger } from '../src/ledger/db.ts';
import { consolidate, consolidationTemplate } from '../src/memory/consolidate.ts';
import { createCore } from '../src/start.ts';
import { activate, history, live, propose, syncRelease } from '../src/versions/index.ts';
import { yuanFixture } from './agent-helpers.ts';
import { forgetFixture } from './forget-fixture.ts';
import { boardClient, saveConfig, testConfig, waitFor } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
const marks = (n: number) => ({ text: JSON.stringify({ lines: Array.from({ length: n }, (_, i) => ({ n: String(i + 1), basis: 'owner' })) }) });
const draft = (body: string) => ({ toolCalls: [{ name: 'propose_skill', arguments: { name: '调研', description: '调研账号', domain: '内容', body } }] });
const sink = () => { const lines: string[] = []; return { write: (s: string) => lines.push(s), text: () => lines.join('') }; };
const skillText = (body: string) => `---\nname: x\ndescription: 示例\n---\n${body}\n`;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-versions-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('技能两次生效后，HTTP 撤回到 v1：SKILL.md 回到 v1 全文，多一条 skill_events，现行版是 3', async () => {
  const f: ReturnType<typeof yuanFixture> = yuanFixture({ toolFactories: [(env) => skillTools({ ledger: f.ledger, config: f.config, env: { YUAN_TEST_KEY: 'fake' } })(env)] });
  let n = 0;
  const turn = async (...plan: object[]) => { f.fake.plan.push(...plan); f.say('存'); n += 1; await waitFor(() => f.ends.length === n); };
  const file = join(f.dataDir, 'skills', '调研', 'SKILL.md');
  await turn(draft('1. 第一版做法\n2. 收尾'), marks(2), { text: '好' });
  const v1 = readFileSync(file, 'utf8');
  await turn(draft('1. 第二版做法\n2. 收尾'), marks(1), { text: '好' });
  expect(readFileSync(file, 'utf8')).not.toBe(v1);
  expect(live(f.ledger, 'skill:调研')?.version).toBe(2);

  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765,
    mount: (a) => { mountSkills(a, { dataDir: f.dataDir, ledger: f.ledger }); mountVersions(a, { dataDir: f.dataDir, ledger: f.ledger }); } });
  const client = await boardClient(f.dataDir, 8765, (u, i) => app.request(u, i));
  const events = () => (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM skill_events').get() as { n: number }).n;
  const before = events();

  const listed = await (await client('/api/versions?artifact=skill:调研')).json() as { versions: { version: number }[] };
  expect(listed.versions.map((v) => v.version)).toEqual([2, 1]);
  const res = await client('/api/versions/rollback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artifact: 'skill:调研', version: 1 }) });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ version: 3 });
  expect(readFileSync(file, 'utf8')).toBe(v1);
  expect(events()).toBe(before + 1);
  expect(live(f.ledger, 'skill:调研')?.version).toBe(3);
  const skills = await (await client('/api/skills')).json() as { live: { name: string; version?: number }[] };
  expect(skills.live.find((s) => s.name === '调研')?.version).toBe(3);
  const bad = await client('/api/versions/rollback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artifact: 'skill:调研', version: 0 }) });
  expect(bad.status).toBe(400);
});

it('yuan rollback skill:x@2 经运行中的 core 撤回；core 没开就报没开', async () => {
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  mkdirSync(join(dir, 'skills', 'x'), { recursive: true });
  const file = join(dir, 'skills', 'x', 'SKILL.md');
  writeFileSync(file, skillText('第一版'));
  const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} });
  try {
    const ledger = new Ledger(dir);
    expect(live(ledger, 'skill:x')).toMatchObject({ version: 1 });
    writeFileSync(file, skillText('第二版')); recordSkillVersion(ledger, dir, 'x', 'yuan', '审查通过');
    writeFileSync(file, skillText('第三版')); recordSkillVersion(ledger, dir, 'x', 'yuan', '审查通过');
    ledger.close();
    const out = sink(); const err = sink();
    expect(await runRollback('skill:x@2', { dataDir: dir, port: core.port, out, err })).toBe(0);
    expect(err.text()).toBe('');
    expect(readFileSync(file, 'utf8')).toBe(skillText('第二版'));
    expect(out.text()).toContain('v2');
  } finally { await core.close(); }
  const probe = createServer(); await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const closed = (probe.address() as AddressInfo).port; await new Promise((r) => probe.close(r));
  const down = sink();
  expect(await runRollback('skill:x@1', { dataDir: dir, port: closed, out: sink(), err: down })).toBe(1);
  expect(down.text()).toBe(`core 没在跑，先 ${yuanCommand(dir, 'start')}\n`);
});

it('提示词来自 versions 表：首启 v1，把现行版换成别的文字，下一次整理发给模型的就是新文字', async () => {
  const f = memoryFixture();
  expect(live(f.ledger, 'prompt:consolidate-purpose')?.version).toBe(1);
  const marker = '换过的提示词-标记-7f3a';
  const body = `${consolidationTemplate('purpose')}\n${marker}`;
  activate(f.ledger, 'prompt:consolidate-purpose', propose(f.ledger, { artifact: 'prompt:consolidate-purpose', body, author: 'owner', reason: '测试' }), 'live');
  const u = f.writer.user('默认中文');
  f.fake.plan.push({ text: JSON.stringify({ actions: [] }) });
  await consolidate({ ...f, variant: 'purpose', now: () => new Date('2026-11-07T16:00:00Z'), env: { YUAN_TEST_KEY: 'fake' } });
  expect(u.event_id).toBeTruthy();
  expect(f.fake.requests[0]?.body).toContain(marker);
});

it('启动真的调了 syncRelease：没改过的提示词直接换新，改过的只多一条 proposed，现行版不动', async () => {
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  const seed = new Ledger(dir);
  syncRelease(seed, 'prompt:consolidate-purpose', '旧的发布文字');
  syncRelease(seed, 'prompt:consolidate-verify', '旧的发布文字');
  activate(seed, 'prompt:consolidate-verify', propose(seed, { artifact: 'prompt:consolidate-verify', body: 'Banz 手改的文字', author: 'owner', reason: '手改' }), 'live');
  const modified = live(seed, 'prompt:consolidate-verify')?.version;
  seed.close();
  const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} });
  try {
    const ledger = new Ledger(dir);
    expect(live(ledger, 'prompt:consolidate-purpose')?.body).toBe(consolidationTemplate('purpose'));
    expect(live(ledger, 'prompt:consolidate-verify')).toEqual({ version: modified, body: 'Banz 手改的文字' });
    const proposed = history(ledger, 'prompt:consolidate-verify').filter((v) => v.state === 'proposed');
    expect(proposed).toHaveLength(1);
    expect(proposed[0]).toMatchObject({ author: 'release', body: consolidationTemplate('verify') });
    ledger.close();
  } finally { await core.close(); }
});

it.skipIf(!filterAvailable)('忘掉之后 versions.body 里不再有原文', async () => {
  const f = forgetFixture();
  propose(f.ledger, { artifact: 'skill:外贸跟进', body: '跟进外贸客户的做法', author: 'yuan', reason: '外贸客户' });
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  const rows = f.ledger.db.prepare('SELECT body, reason FROM versions').all() as { body: string | null; reason: string }[];
  expect(rows.some((r) => `${r.body}${r.reason}`.includes('外贸'))).toBe(false);
  expect(rows.some((r) => r.body === '[已忘掉]')).toBe(true);
});
