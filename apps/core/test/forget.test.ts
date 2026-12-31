import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, dirname } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readArchiveLines } from '../src/memory/archive.ts';
import { forgetPreview, getForgetProposal } from '../src/memory/forget.ts';
import { createBackup, takeBackupLock } from '../src/ops/backup.ts';
import { restoreBackup } from '../src/ops/restore.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { keptDir, ticketVersions } from '../src/ledger/kept.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { contentHash, forgetFixture } from './forget-fixture.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present } from './helpers.ts';
import { platform } from '../src/platform/index.ts';
import { SLOW } from './slow.ts';

const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
vi.setConfig({ testTimeout: 30000 * SLOW });
it('D67 派单时保存本批 chat 来源，模型不能伪造 src；老单兼容空来源', async () => {
  const f = memoryFixture(); f.writer.ensureMemoryRepo(); const u = f.writer.user('请修测试'); f.ledger.recordUser(u);
  const workers = loadWorkers(join(f.dataDir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } };
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ...f, workers, deviceId: 'mac', turnId: 'turn-source', threadId: 'thr-main', srcEventIds: [u.event_id], wake: () => {}, updated: () => {} }).find(t => t.name === 'dispatch_task'));
  const out = (await tool.execute('test', { title: '修测试', goal: '补回归', repo: join(f.dataDir, 'memory') })).details as { ticket_id: string };
  expect(JSON.parse((f.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(out.ticket_id) as { mandate: string }).mandate).src_event_ids).toEqual([u.event_id]);
});
it('D67 真实 Router 派单采集同批全部 Banz 原话，排除 worker 来源', async () => {
  const f = memoryFixture(); f.writer.ensureMemoryRepo(); const repo = join(f.dataDir, 'memory');
  const workers = loadWorkers(join(f.dataDir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } };
  const router = new Yuan({ voiceModel: null, ...f, workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {}, retryDelaysMs: [0, 0, 0] });
  const a = f.writer.user('修一个测试'); const b = f.writer.user('同时检查类型'); f.ledger.recordUser(a); f.ledger.recordUser(b);
  f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,body,created_at) VALUES('worker-input','worker','thr-main','工人数据','2026-11-07')").run();
  f.fake.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '修测试', goal: '补回归', repo } }] }, { text: '任务已记下。' });
  try {
    router.kick(); await router.settled();
    const rows = f.ledger.db.prepare('SELECT mandate FROM tickets').all() as { mandate: string }[];
    expect(rows).toHaveLength(1); expect(JSON.parse(present(rows[0]).mandate).src_event_ids).toEqual([a.event_id, b.event_id]);
  } finally { await router.close(); }
});
it('预览按 event_id 撤回无关键词派生物，返回仅计数，proposal 的摘要不会让自身立即过期', async () => {
  const f = forgetFixture(); const before = f.writer.readMemory('profile.md').text;
  const { details, proposal } = await f.propose();
  expect(Object.keys(details).sort()).toEqual(['counts', 'proposal_id', 'text']);
  expect(JSON.stringify(details)).not.toContain('外贸'); expect(JSON.stringify(details)).not.toContain(f.source.event_id);
  expect(proposal.status).toBe('pending');
  expect(proposal.scope.memory_items.some(i => i.summary.includes('文字没有关键词'))).toBe(true);
  expect(proposal.scope.thread_cards.map(c => c.file)).toEqual(expect.arrayContaining([`memory/${f.directCard}`, `memory/${f.derivedCard}`]));
  expect(proposal.scope.mandates.map(t => t.id)).toContain(f.ticket.id);
  expect(proposal.scope.archive_lines.some(l => l.event_id && readArchiveLines(f.dataDir).some(e => e.event_id === l.event_id && e.type === 'memory_change' && !e.text.includes('外贸')))).toBe(true);
  expect(f.writer.readMemory('profile.md').text).toBe(before);
});
it.skipIf(!filterAvailable)('指标4/F18：真实 filter-repo 清流水、派生物、历史、备份、账本和日志；墓碑无原文且续号不撞', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose();
  const highWater = Math.max(...readArchiveLines(f.dataDir).map(e => e.device_seq));
  const keptCard = readFileSync(join(f.dataDir, 'memory', f.keptCard));
  const confirmation = f.confirmation(proposal.id, proposal.digest);
  const result = f.writer.forgetExecute(confirmation, proposal);
  expect(result).toMatchObject({ ok: true, tombstone_id: expect.any(String) });
  for (const root of ['archive', 'memory', 'backups', 'logs']) {
    const out = spawnSync('rg', ['--hidden', '--glob', '!.git/**', '-a', '-F', '外贸', join(f.dataDir, root)], { encoding: 'utf8' });
    expect(out.status, `${root}: ${out.stdout}`).toBe(1);
  }
  const history = f.git('log', '-p', '--all'); expect(history).not.toContain('外贸'); expect(history).not.toContain('文字没有关键词的派生事实'); expect(history).not.toContain(f.source.event_id);
  expect(existsSync(join(f.dataDir, 'memory', f.directCard))).toBe(false); expect(existsSync(join(f.dataDir, 'memory', f.derivedCard))).toBe(false);
  expect(readFileSync(join(f.dataDir, 'memory', f.keptCard))).toEqual(keptCard);
  const profile = f.writer.readMemory('profile.md').text; expect(profile).toContain('每周跑步'); expect(profile).not.toContain('文字没有关键词');
  const t = f.ledger.db.prepare('SELECT title,goal,mandate,status FROM tickets WHERE id=?').get(f.ticket.id);
  expect(t).toMatchObject({ title: '[已忘掉]', goal: '[已忘掉]', status: 'open' });
  expect(JSON.parse((t as { mandate: string }).mandate)).toMatchObject({ forgotten: true, src_event_ids: [] });
  expect(new Tickets(f.ledger).view(f.ticket.id)).toMatchObject({ title: '[已忘掉]', ticket_status: 'open' });
  expect(f.ledger.db.prepare('SELECT card_path FROM threads WHERE id=?').get('thr-derived')).toEqual({ card_path: null });
  expect(readFileSync(join(f.dataDir, 'backups/keep.txt'), 'utf8')).toBe('保留备份');
  expect(readFileSync(join(f.dataDir, 'logs/core-test.log'), 'utf8')).toBe('保留日志\r\n');
  expect(readFileSync(join(f.dataDir, 'ledger.db')).includes(Buffer.from('外贸'))).toBe(false);
  const tombstones = readFileSync(join(f.dataDir, 'memory/.tombstones.jsonl'), 'utf8'); expect(tombstones).not.toContain('外贸');
  const tombstone = JSON.parse(tombstones.trim()); expect(tombstone.scope).toMatchObject({ archive_lines: proposal.scope.archive_lines.length, thread_cards: 2, backups: 1 });
  expect(tombstone.confirmation).toEqual({ method: 'session_nonce', session_hash: expect.stringMatching(/^[a-f0-9]{64}$/), nonce_hash: confirmation.nonce_hash });
  expect(getForgetProposal(f.ledger, proposal.id)).toMatchObject({ status: 'executed', terms: null, tombstone_id: result.tombstone_id });
  const restart = new MemoryWriter({ dataDir: f.dataDir, deviceId: 'mac', timezone: f.config.timezone });
  const next = restart.user('后续原话'); expect(next.device_seq).toBeGreaterThan(highWater + 1);
  expect(new Set(readArchiveLines(f.dataDir).map(e => e.event_id)).size).toBe(readArchiveLines(f.dataDir).length);
}, 30000);
it.skipIf(!filterAvailable)('JSON 列结构化擦除：mandate/approvals/worker_events 仍是合法 JSON，结构字段保留，其他单的 json_extract 和看板解析不抛错', async () => {
  const f = forgetFixture();
  const other = new Tickets(f.ledger).dispatch('dispatch-other', { title: '无关任务', goal: '无关目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  f.ledger.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('apr-forget',?,'push',?,'pending')").run(other.id, JSON.stringify({ action: 'push', request: { command: 'git push 外贸分支' }, note: '无关' }));
  const repoBefore = JSON.parse(f.ticket.mandate).repo as string;
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  const row = f.ledger.db.prepare('SELECT title,goal,mandate FROM tickets WHERE id=?').get(f.ticket.id) as { title: string; goal: string; mandate: string };
  expect(row.title).toBe('[已忘掉]'); expect(row.goal).toBe('[已忘掉]');
  const mandate = JSON.parse(row.mandate) as Record<string, unknown>;
  expect(mandate).toMatchObject({ forgotten: true, src_event_ids: [], repo: repoBefore, forbidden: expect.arrayContaining(['push']) });
  expect(row.mandate).not.toContain('外贸'); expect(row.mandate).not.toContain(f.source.event_id);
  expect(() => f.ledger.db.prepare("SELECT json_extract(mandate,'$.repo') AS repo FROM tickets").all()).not.toThrow();
  const detail = JSON.parse((f.ledger.db.prepare("SELECT detail FROM approvals WHERE id='apr-forget'").get() as { detail: string }).detail);
  expect(detail).toEqual({ action: 'push', request: { command: '[已忘掉]' }, note: '无关' });
  const payload = JSON.parse((f.ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id='fake'").get() as { payload: string }).payload);
  expect(payload).toEqual({ text: '[已忘掉]' });
  expect(() => new Tickets(f.ledger).view(other.id)).not.toThrow();
}, 30000);
it.skipIf(!filterAvailable)('验收里有主人原话：预览算进范围，执行后按结构擦掉，仍是 runner 读得懂的数组', async () => {
  const f = forgetFixture();
  const t = new Tickets(f.ledger).dispatch('dispatch-acc', { title: '无关任务', goal: '无关目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac',
    acceptance: [{ kind: 'command', cmd: 'node check.js 外贸' }, { kind: 'files', exist: ['out/report.md'] }] });
  const { proposal } = await f.propose();
  expect(proposal.scope.mandates.map(m => m.id)).toContain(t.id);
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  const acceptance = (f.ledger.db.prepare('SELECT acceptance FROM tickets WHERE id=?').get(t.id) as { acceptance: string }).acceptance;
  expect(acceptance).not.toContain('外贸');
  expect(JSON.parse(acceptance)).toEqual([{ kind: 'command', cmd: '[已忘掉]' }, { kind: 'files', exist: ['out/report.md'] }]);
}, 30000);
// 工人里 PATH 最前是地板垫片（shims/floor.sh），把它软链进单独的 PATH 就找不到真命令。
const realBin = (tool: string) => present((process.env.PATH ?? '').split(delimiter).map(d => join(d, tool))
  .map(p => (platform.info.os === 'windows' ? `${p}.exe` : p)).find(p => existsSync(p) && !readFileSync(p).subarray(0, 300).toString().includes('open 档的命令垫片')));
it('缺少 git-filter-repo 时先拒绝，无业务文件变化且失败日志说明 preflight/filter_repo_missing，无墓碑', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const confirmation = f.confirmation(proposal.id, proposal.digest);
  const toolDir = mkdtempSync(join(tmpdir(), 'yuan-forget-path-'));
  // Windows 上建不了文件软链：rg 复制一份，git 用它自己那个只有 git 的目录。
  if (platform.info.os === 'windows') copyFileSync(realBin('rg'), join(toolDir, 'rg.exe'));
  else for (const tool of ['git', 'rg']) symlinkSync(realBin(tool), join(toolDir, tool));
  const old = process.env.PATH; process.env.PATH = platform.info.os === 'windows' ? [toolDir, dirname(realBin('git'))].join(delimiter) : toolDir;
  const before = contentHash(f.dataDir, ['archive', 'memory', 'backups']);
  try {
    expect(spawnSync('git', ['--version']).status).toBe(0);
    expect(() => f.writer.forgetExecute(confirmation, proposal)).toThrow('filter_repo_missing');
  }
  finally { process.env.PATH = old; }
  expect(f.writer.readMemory('profile.md').text).toContain('外贸'); expect(existsSync(join(f.dataDir, 'memory/.tombstones.jsonl'))).toBe(false);
  expect(getForgetProposal(f.ledger, proposal.id)?.status).toBe('failed');
  const logs = readdirSync(join(f.dataDir, 'logs')).map(p => readFileSync(join(f.dataDir, 'logs', p), 'utf8')).join('');
  expect(logs).toContain('filter_repo_missing'); expect(logs).toContain('preflight');
  expect(contentHash(f.dataDir, ['archive', 'memory', 'backups'])).toBe(before);
  expect(readFileSync(join(f.dataDir, 'logs/core-test.log'), 'utf8')).toBe('保留日志\r\n外贸旧日志\r\n');
});
it('Writer 不信任伪造、未消费、卡种不对或摘要不对的 confirmation', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const good = f.confirmation(proposal.id, proposal.digest); const before = contentHash(f.dataDir);
  for (const confirmation of [{ ...good, nonce_hash: 'fake' }, { ...good, used_at: null }, { ...good, card_kind: 'accepted' }, { ...good, action_digest: 'fake' }]) expect(() => f.writer.forgetExecute(confirmation, proposal)).toThrow('nonce_invalid');
  expect(contentHash(f.dataDir)).toBe(before);
});
it('propose_forget 参数受限且不接受工人来源，无删除工具暴露给模型', async () => {
  const f = memoryFixture(); const batch = [{ id: 'worker-fake', source: 'worker', thread_id: 'thr-main', ticket_id: null, body: '忘掉', processed: 0, created_at: new Date().toISOString(), via: 'web', turn_id: null, schedule_name: null, episode_id: null }];
  const all = memoryTools({ ...f, turnId: 'turn-no-chat', batch }); const t = present(all.find(t => t.name === 'propose_forget'));
  for (const terms of [[], [''], ['\n'], Array.from({ length: 11 }, () => '字')]) expect((await t.execute('test', { terms })).details).toMatchObject({ ok: false, code: 'invalid_args' });
  expect((await t.execute('test', { terms: ['字'.repeat(201)] })).details).toMatchObject({ ok: false, code: 'no_owner_source' });
  expect((await t.execute('test', { terms: ['外贸'] })).details).toMatchObject({ ok: false, code: 'no_owner_source' });
  expect(all.map(t => t.name)).not.toContain('forget_execute');
  f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,body,created_at) VALUES('worker-fake','worker','thr-main','数据','2026-11-07')").run();
  f.fake.plan.push({ toolCalls: [{ name: 'propose_forget', arguments: { terms: ['外贸'] } }] }, { text: '只处理工人数据。' }); f.router.kick(); await f.router.settled();
  expect(f.ledger.db.prepare('SELECT * FROM forget_proposals').all()).toEqual([]); expect(f.fake.requests[1]?.body).toContain('只能查，不能动手');
});
it('FakeLLM Router 调 propose_forget 仅产生 pending，二次请求看不到匹配内容', async () => {
  const f = forgetFixture(); const before = f.writer.readMemory('profile.md').text;
  f.fake.plan.push({ toolCalls: [{ name: 'propose_forget', arguments: { terms: ['外贸'] } }] }, { text: '已生成删除预览，等 Banz 在看板确认。' });
  await f.say('忘掉外贸那件事');
  expect(f.ledger.db.prepare("SELECT status FROM forget_proposals").all()).toEqual([{ status: 'pending' }]);
  const body = JSON.parse(present(f.fake.requests[1]).body) as { messages: { role: string; content: string }[] };
  const result = present(body.messages.find(m => m.role === 'tool')).content;
  expect(result).toContain('proposal_id'); expect(result).not.toContain('外贸'); expect(result).not.toContain('文字没有关键词');
  expect(f.writer.readMemory('profile.md').text).toBe(before);
});
it('预览拒绝软链，不搜索或改写树外文件', async () => {
  const f = forgetFixture(); symlinkSync(join(f.dataDir, 'config'), join(f.dataDir, 'backups/escape'));
  await expect(f.propose()).rejects.toThrow();
});
it.skipIf(!filterAvailable)('忘掉一张票，拷进数据目录的那张图一起删；别的票的图不动', async () => {
  const f = forgetFixture();
  const put = (ticket: string) => { const dir = join(f.dataDir, 'pictures', ticket); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'home.png'), 'png'); return join(dir, 'home.png'); };
  const gone = put(f.ticket.id); const kept = put('tkt-other');
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(existsSync(gone)).toBe(false);
  expect(existsSync(kept)).toBe(true);
});
it.skipIf(!filterAvailable)('执行中途失败：标 failed、日志带具体阶段与已改写提示，绝不写墓碑', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const confirmation = f.confirmation(proposal.id, proposal.digest);
  const spy = vi.spyOn(f.ledger.db, 'pragma').mockImplementation(() => { throw new Error('injected checkpoint failure'); });
  try { expect(() => f.writer.forgetExecute(confirmation, proposal)).toThrow('forget_failed'); }
  finally { spy.mockRestore(); }
  expect(getForgetProposal(f.ledger, proposal.id)?.status).toBe('failed'); expect(existsSync(join(f.dataDir, 'memory/.tombstones.jsonl'))).toBe(false);
  const logs = readdirSync(join(f.dataDir, 'logs')).map(p => readFileSync(join(f.dataDir, 'logs', p), 'utf8')).join(''); expect(logs).toContain('ledger'); expect(logs).toContain('partial');
});
it.skipIf(!filterAvailable)('最终标记执行状态失败时撤回刚写的两处墓碑，不能留成功回执', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const confirmation = f.confirmation(proposal.id, proposal.digest);
  f.ledger.db.exec("CREATE TRIGGER fail_forget_final BEFORE UPDATE OF status ON forget_proposals WHEN NEW.status='executed' BEGIN SELECT RAISE(ABORT,'test final failure'); END");
  expect(() => f.writer.forgetExecute(confirmation, proposal)).toThrow('forget_failed');
  expect(existsSync(join(f.dataDir, 'memory/.tombstones.jsonl'))).toBe(false);
  expect(readArchiveLines(f.dataDir).some(e => e.type === 'tombstone')).toBe(false);
  expect(getForgetProposal(f.ledger, proposal.id)).toMatchObject({ status: 'failed', tombstone_id: null, executed_at: null });
});
it.skipIf(!filterAvailable)('D67 anchors、源链、无关键词备份和另一个预览均撤回，保留无关旧单', async () => {
  const f = forgetFixture();
  const change = present(readArchiveLines(f.dataDir).find(e => e.type === 'memory_change' && e.src_event_ids.includes(f.source.event_id)));
  f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '候选', text: '来自整理结果的二级派生', status: 'proposed', src: [change.event_id], at: '2026-11-07' }], { by: 'yuan', message: '二级派生', srcEventIds: [change.event_id] });
  const card = { file: 'threads/thr-main.md' };
  // Banz 手改后缺了其他元数据，合法 anchors 仍必须被反查，不能因整卡校验失败而漏删。
  writeFileSync(join(f.dataDir, 'memory', card.file), `---\nanchors: ["${f.source.event_id}"]\n---\n没有关键词的手改卡片\n`);
  writeFileSync(join(f.dataDir, 'backups/derived.txt'), `不含关键词的备份 <!-- src:${f.source.event_id} -->`);
  const old = new Tickets(f.ledger).dispatch('old-no-src', { title: '保留旧单', goal: '保留目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  f.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ completion: [] }), old.id);
  const first = await f.propose(); const second = await f.propose(['外贸'], 'turn-second');
  expect(second.proposal.scope.backups.map(b => b.file)).toContain('backups/derived.txt');
  expect(second.proposal.scope.thread_cards.map(c => c.file)).toContain(`memory/${card.file}`);
  f.writer.forgetExecute(f.confirmation(second.proposal.id, second.proposal.digest), second.proposal);
  expect(f.writer.readMemory('preferences.md').text).not.toContain('来自整理结果');
  expect(existsSync(join(f.dataDir, 'backups/derived.txt'))).toBe(false);
  expect(getForgetProposal(f.ledger, first.proposal.id)).toMatchObject({ status: 'superseded', terms: null });
  expect(new Tickets(f.ledger).get(old.id)?.title).toBe('保留旧单');
  f.fake.plan.push({ text: '后续正常对话。' }); await f.say('聊个新话题'); expect(f.router.status).toBe('idle');
});
it.skipIf(!filterAvailable)('event_id 必须精确匹配，前缀相同的另一个来源在当前文件和历史中均保留', async () => {
  const f = forgetFixture(); const event = f.writer.taskEvent('另一条独立事件', `${f.source.event_id}0`, 'tkt-independent');
  writeFileSync(join(f.dataDir, 'backups/prefix.txt'), `另一份独立备份 <!-- src:${event.event_id} -->`);
  f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '候选', text: '前缀相似但不该删除的记忆', status: 'proposed', src: [event.event_id], at: '2026-11-07' }], { by: 'yuan', message: '保留前缀相似的来源', srcEventIds: [event.event_id] });
  const { proposal } = await f.propose(); f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(f.writer.readMemory('preferences.md').text).toContain('前缀相似但不该删除的记忆');
  expect(f.git('log', '-p', '--all')).toContain('前缀相似但不该删除的记忆');
  expect(readFileSync(join(f.dataDir, 'backups/prefix.txt'), 'utf8')).toContain(event.event_id);
});

it.skipIf(!filterAvailable)('F18×备份：整份快照列入范围并整套删掉，备份里不留 forget 前的记忆包；重做的备份恢复出来也搜不到', async () => {
  const f = forgetFixture();
  const snap = createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual' });
  expect(existsSync(join(snap.dir, 'memory.bundle'))).toBe(true);
  const { proposal } = await f.propose();
  expect(proposal.scope.backups.map(b => b.file)).toContain(`backups/${snap.name}`);
  expect(forgetPreview(proposal).boundary).toContain(snap.name);
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(existsSync(snap.dir)).toBe(false);
  const left = readdirSync(join(f.dataDir, 'backups'), { recursive: true }).map(String);
  expect(left.filter(p => p.endsWith('memory.bundle'))).toEqual([]);
  expect(spawnSync('rg', ['--hidden', '-a', '-F', '外贸', join(f.dataDir, 'backups')]).status).toBe(1);
  // core 在 forget 后重做一份；把它恢复出来，原话、账本、记忆历史都搜不到。
  const after = createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'after_forget' });
  const target = join(mkdtempSync(join(tmpdir(), 'yuan-forget-restore-')), 'data'); restoreBackup(after.dir, target);
  expect(spawnSync('rg', ['--hidden', '--glob', '!.git/**', '-a', '-F', '外贸', target]).status).toBe(1);
  expect(execFileSync('git', ['-C', join(target, 'memory'), 'log', '-p', '--all'], { encoding: 'utf8' })).not.toContain('外贸');
});

it('备份进行中 forget 不动手：卡在 backup_lock、标 failed、业务文件不变', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const confirmation = f.confirmation(proposal.id, proposal.digest);
  const before = contentHash(f.dataDir, ['archive', 'memory', 'backups']);
  const release = takeBackupLock(f.dataDir);
  try { expect(() => f.writer.forgetExecute(confirmation, proposal)).toThrow(); } finally { release(); }
  expect(getForgetProposal(f.ledger, proposal.id)?.status).toBe('failed');
  expect(contentHash(f.dataDir, ['archive', 'memory', 'backups'])).toBe(before);
  const logs = readdirSync(join(f.dataDir, 'logs')).map(p => readFileSync(join(f.dataDir, 'logs', p), 'utf8')).join('');
  expect(logs).toContain('backup_lock');
});

it.skipIf(!filterAvailable)('忘记：命中的任务旧版副本整个删、版本行清空；没命中的留着，内容命中关键词的副本也删', async () => {
  const f = forgetFixture();
  const other = new Tickets(f.ledger).dispatch('dispatch-kept', { title: '跑步计划', goal: '排一周', repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const copy = (ticketId: string, rel: string, text: string) => {
    const path = join(keptDir(f.dataDir, ticketId), 'v1', rel);
    mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); chmodSync(path, 0o444);
    return { rel, path };
  };
  const doomed = copy(f.ticket.id, 'a.md', '没有关键词');
  const kept = copy(other.id, 'keep.md', '跑步');
  const hit = copy(other.id, 'sub/hit.jsonl', '外贸一行\n别的一行\n');
  const row = f.ledger.db.prepare("INSERT INTO ticket_versions (ticket_id,n,saved_at,files) VALUES (?,1,'2026-12-30',?)");
  row.run(f.ticket.id, JSON.stringify([doomed])); row.run(other.id, JSON.stringify([kept, hit]));
  const { proposal } = await f.propose();
  expect(f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal)).toMatchObject({ ok: true });
  expect(existsSync(keptDir(f.dataDir, f.ticket.id))).toBe(false);
  expect(existsSync(hit.path)).toBe(false);
  expect(readFileSync(kept.path, 'utf8')).toBe('跑步');
  expect(f.ledger.db.prepare('SELECT files FROM ticket_versions WHERE ticket_id=?').get(f.ticket.id)).toEqual({ files: '[]' });
  expect(ticketVersions(f.ledger, other.id)[0]?.files).toEqual([kept.path]);
});
