import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { consolidate, consolidationPrompt, consolidationTemplate } from '../src/memory/consolidate.ts';
import { MEMORY_MODEL_TIMEOUT_MS } from '../src/memory/llm.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { parseMemory } from '../src/memory/format.ts';
import { memoryFixture } from './memory-fixture.ts';
import { createGate } from './fakes/fake-llm.ts';

const now = () => new Date('2026-11-07T16:00:00Z');
function setup() {
  const f = memoryFixture();
  return { ...f, run: (extra: Partial<Parameters<typeof consolidate>[0]> = {}) => consolidate({ ...f, variant: 'purpose', now, env: { YUAN_TEST_KEY: 'fake' }, ...extra }) };
}
const add = (src: string[], text = '默认中文') => ({ op: 'add', kind: 'preference', file: 'preferences.md', section: '偏好', status: 'stated', text, condition: null, src });
const respond = (f: ReturnType<typeof setup>, actions: unknown[]) => f.fake.plan.push({ text: JSON.stringify({ actions }) });
const logs = (f: ReturnType<typeof setup>) => readFileSync(join(f.dataDir, 'logs/core-2026-11-08.log'), 'utf8');

it('F9：按本设备 seq 只整理对话；同批再跑 noop，文件和提交数不变；提交列齐来源和 trailer', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); const a = f.writer.assistant('好', 't', [u.event_id]);
  f.writer.taskEvent('工人事件不能记', 'worker:one', 'ticket'); f.writer.toolSummary('工具摘要不能记', 't', 'op');
  respond(f, [add([u.event_id])]);
  expect(await f.run()).toMatchObject({ status: 'ok', eventIds: [u.event_id, a.event_id] });
  const file = f.writer.readMemory('preferences.md'); const count = f.git('rev-list', '--count', 'HEAD');
  const message = f.git('log', '-1', '--format=%B');
  expect(message).toContain('consolidate: purpose 2026-11-08');
  for (const e of [u, a]) expect(message).toContain(`src: ${e.event_id}`);
  expect(message.trim().endsWith('Seq-Range: mac 1..4')).toBe(true);
  expect(await f.run()).toMatchObject({ status: 'noop' });
  expect(f.writer.readMemory('preferences.md')).toEqual(file); expect(f.git('rev-list', '--count', 'HEAD')).toBe(count);
  expect(f.fake.requests).toHaveLength(1);
  const prompt = f.fake.requests[0]?.body ?? ''; expect(prompt).not.toContain('工人事件不能记'); expect(prompt).not.toContain('工具摘要不能记');
  expect(f.ledger.db.prepare('SELECT last_consolidated_seq,last_consolidated_at FROM memory_progress').get()).toMatchObject({ last_consolidated_seq: 4, last_consolidated_at: now().toISOString() });
  expect(JSON.parse(logs(f).trim().split('\n')[0] ?? '{}')).toMatchObject({ type: 'consolidate', status: 'ok', variant: 'purpose', model: 'router', tokens: expect.any(Number) });
});
it('F9：commit 后账本前崩溃，下次从 trailer 补齐 progress 和 runs，不重调模型', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); respond(f, [add([u.event_id])]);
  expect(await f.run({ afterCommit: () => { throw new Error('模拟崩溃'); } })).toMatchObject({ status: 'failed' });
  const count = f.git('rev-list', '--count', 'HEAD');
  expect(await f.run()).toMatchObject({ status: 'noop' });
  expect(f.fake.requests).toHaveLength(1); expect(f.git('rev-list', '--count', 'HEAD')).toBe(count);
  expect(f.ledger.db.prepare('SELECT last_consolidated_seq FROM memory_progress').get()).toEqual({ last_consolidated_seq: 1 });
  expect(f.ledger.db.prepare("SELECT model,status FROM consolidation_runs WHERE status='ok'").all()).toEqual([{ model: 'router', status: 'ok' }]);
});
it('幂等文字去重忽略空白和 Unicode 形态；新批重复 add 不重复行', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); respond(f, [add([u.event_id])]); await f.run();
  const next = f.writer.user('再说一次默认中文'); respond(f, [add([next.event_id], ' 默认中文  ')]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { add: 0 } });
  expect(parseMemory(f.writer.readMemory('preferences.md').text).items).toHaveLength(1);
});
it.each([
  ['香菜火锅里煮过的可以，生的不行', '香菜：火锅里煮过的可以，生的不行'],
  ['晚上十一点以后别给我发消息，除非线上挂了', '晚上十一点以后不要发消息，除非线上挂了'],
  ['我上周搬到上海了，但是箱子还没拆完', '住在上海'],
])('F14：原话带条件、模型换了说法照样记下（%s）', async (said, text) => {
  const f = setup(); const u = f.writer.user(said); respond(f, [add([u.event_id], text)]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { add: 1, keep: 0 } });
  expect(parseMemory(f.writer.readMemory('preferences.md').text).items.map(i => i.text)).toEqual([text]);
  const v = f.writer.user(said); const id = parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.id;
  respond(f, [{ op: 'update', id, text: `${text}（又说了一次）`, condition: null, src: [v.event_id] }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { update: 1, keep: 0 } });
});
it('F14：模型把条件单列出来时并进文字', async () => {
  const f = setup(); const u = f.writer.user('火锅里的可以，生的不行'); respond(f, [{ ...add([u.event_id], '能吃香菜'), condition: '火锅里的可以，生的不行' }]);
  await f.run(); expect(f.writer.readMemory('preferences.md').text).toContain('能吃香菜（条件：火锅里的可以；生的不行）');
});
it.each(['supersede', 'add'] as const)('主人点头后，文字一样的建议转成 confirmed（模型用 %s）', async op => {
  const f = setup(); const a = f.writer.assistant('要不要每周日晚八点复盘一次？', 't', [f.writer.user('帮我想想复盘').event_id]);
  const id = f.writer.editMemory('profile.md', () => [{ type: 'add', section: '约定', status: 'proposed', text: '每周日晚八点复盘一次', src: [a.event_id], at: '2026-11-07' }], { by: 'yuan', message: '预置', srcEventIds: [a.event_id] }).itemIds[0];
  const u = f.writer.user('行，就这么定');
  const next = { ...add([a.event_id, u.event_id], '每周日晚八点复盘一次'), kind: 'state', file: 'profile.md', section: '约定', status: 'confirmed' };
  respond(f, [op === 'add' ? next : { op, id, replacement: next }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { add: 0, update: 1, supersede: 0, keep: 0 } });
  const items = parseMemory(f.writer.readMemory('profile.md').text).items;
  expect(items).toHaveLength(1); expect(items[0]).toMatchObject({ id, status: 'confirmed', src: [u.event_id] });
});
it('没有主人原话作依据的不转正；已经定下的不会被同样文字的建议降回去', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); const a = f.writer.assistant('建议每天写日报', 't', [u.event_id]);
  const seed = (status: 'proposed' | 'confirmed', text: string, src: string) => f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '偏好', status, text, src: [src], at: '2026-11-07' }], { by: 'yuan', message: '预置', srcEventIds: [src] });
  seed('proposed', '每天写日报', a.event_id); seed('confirmed', '默认中文', u.event_id);
  respond(f, [{ ...add([a.event_id], '每天写日报'), status: 'confirmed' }, { ...add([a.event_id], '默认中文'), status: 'proposed' }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { add: 0, update: 0 } });
  expect(parseMemory(f.writer.readMemory('preferences.md').text).items.map(i => i.status)).toEqual(['proposed', 'confirmed']);
});
it.each(['add', 'update'] as const)('170 %s 按子句去重条件，保留每个未出现的条件', async op => {
  for (const [text, condition, expected] of [
    ['不吃香菜；生的香菜不行，火锅里煮过的可以。', '火锅里煮过的可以，生的香菜不行', '不吃香菜；生的香菜不行，火锅里煮过的可以。'],
    // 任务书真实样本存在省略主语的非子串；按明确的子串算法保留，避免推断同义导致条件丢失。
    ['不吃香菜；生的香菜不行，火锅里煮过的可以。', '火锅里煮过的可以，生的不行', '不吃香菜；生的香菜不行，火锅里煮过的可以。（条件：生的不行）'],
    ['香菜：生的不吃，火锅里煮过的可以吃', '仅适用于香菜；生的不吃，火锅里煮过的可以吃', '香菜：生的不吃，火锅里煮过的可以吃（条件：仅适用于香菜）'],
    ['不吃香菜', '只限生食', '不吃香菜（条件：只限生食）'],
    ['不吃香菜', ' 仅适用于香菜， 生食 ; 拌面、，。 ', '不吃香菜（条件：仅适用于香菜；生食；拌面）'],
    ['不吃香菜', '，；;。 、 ', '不吃香菜'],
  ]) {
    const f = setup(); const u = f.writer.user('香菜偏好');
    const id = op === 'update' ? f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '偏好', status: 'stated', text: '旧偏好', src: [u.event_id], at: '2026-11-08' }], { by: 'yuan', message: '预置', srcEventIds: [u.event_id] }).itemIds[0] : undefined;
    respond(f, [op === 'add' ? { ...add([u.event_id], text), condition } : { op, id, text, condition, src: [u.event_id] }]);
    expect(await f.run()).toMatchObject({ status: 'ok', actions: { [op]: 1 } });
    expect(parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.text).toBe(expected);
  }
});
it.each([null, '', '  '])('170 condition=%j 且 text 已完整覆盖原话条件时不追加也不丢弃', async condition => {
  const f = setup(); const text = '火锅里的可以，生的不行'; const u = f.writer.user(text);
  respond(f, [{ ...add([u.event_id], text), condition }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { add: 1, keep: 0 } });
  expect(parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.text).toBe(text);
});
it('F15：assistant 的 stated 降为 proposed；event 丢弃，未知 src 拒绝且不推进', async () => {
  const f = setup(); const u = f.writer.user('建议一下'); const a = f.writer.assistant('建议中文', 't', [u.event_id]);
  respond(f, [add([a.event_id]), { ...add([u.event_id], '临时事件'), kind: 'event' }]); await f.run();
  expect(parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.status).toBe('proposed');
  expect(f.writer.readMemory('preferences.md').text).not.toContain('临时事件');
  f.writer.user('新批'); respond(f, [add(['evt-unknown'])]);
  expect(await f.run()).toMatchObject({ status: 'failed' }); expect(f.writer.readMemory('preferences.md').text).not.toContain('evt-unknown');
});
it('纠错与四动作：周三 supersede 到周四；update/keep 保留其他旧行，多文件一次提交', async () => {
  const f = setup(); const u = f.writer.user('面试周四，偏好中文');
  const old = f.writer.editMemory('profile.md', () => [{ type: 'add', section: '日程', status: 'stated', text: '面试周三', src: [u.event_id], at: '2026-11-07' }], { by: 'yuan', message: '预置错误', srcEventIds: [u.event_id] }).itemIds[0];
  appendFileSync(join(f.dataDir, 'memory/profile.md'), '- 手改保留原行  \n');
  respond(f, [{ op: 'supersede', id: old, replacement: { ...add([u.event_id], '面试周四'), kind: 'state', file: 'profile.md', section: '日程' } }, add([u.event_id])]);
  const result = await f.run({ variant: 'verify' }); expect(result.status).toBe('ok');
  const doc = parseMemory(f.writer.readMemory('profile.md').text);
  const current = doc.items.find(i => i.text === '面试周四');
  expect(doc.items.find(i => i.id === old)).toMatchObject({ text: '面试周三', status: `superseded→${current?.id}` });
  expect(f.writer.readMemory('profile.md').text).toContain('- 手改保留原行  <!-- m:'); expect(current?.status).toBe('stated');
  expect(f.git('show', '--format=', '--name-only', 'HEAD').trim().split('\n')).toEqual(['preferences.md', 'profile.md']);
  f.writer.user('更新为默认简体中文'); respond(f, [{ op: 'update', id: parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.id, text: '默认简体中文', condition: null, src: [u.event_id] }, { op: 'keep', id: current?.id }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { update: 1, keep: 1 } });
});
it('哈希冲突必须整批重读并重新问模型，保留模型调用期间的手改', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); respond(f, [add([u.event_id])]); respond(f, [add([u.event_id])]);
  const original = f.writer.applyMemoryBatch.bind(f.writer); let first = true;
  vi.spyOn(f.writer, 'applyMemoryBatch').mockImplementation((edits, meta) => {
    if (first) { first = false; appendFileSync(join(f.dataDir, 'memory/preferences.md'), '- 手改优先\n'); }
    return original(edits, meta);
  });
  expect(await f.run()).toMatchObject({ status: 'ok' }); expect(f.fake.requests).toHaveLength(2);
  expect(f.fake.requests[1]?.body).toContain('手改优先'); expect(f.writer.readMemory('preferences.md').text).toContain('手改优先');
});
it('解析失败重试一次，再换备用档；consolidate 档优先于 router，显式 model 优先', async () => {
  const f = setup(); const u = f.writer.user('默认中文');
  f.config.models.consolidate = { provider: 'local', model: 'sleep' }; f.config.models.fallback = { provider: 'local', model: 'backup' };
  f.fake.plan.push({ text: '坏 JSON' }, { text: '还是坏 JSON' }); respond(f, [add([u.event_id])]);
  expect(await f.run()).toMatchObject({ status: 'ok' });
  expect(f.fake.requests.map(r => (JSON.parse(r.body) as { model: string }).model)).toEqual(['sleep', 'sleep', 'backup']);
  expect(f.ledger.db.prepare("SELECT model FROM consolidation_runs WHERE status='ok'").get()).toEqual({ model: 'fallback' });
  f.writer.user('下一批'); respond(f, []); await f.run({ model: 'router' });
  expect((JSON.parse(f.fake.requests.at(-1)?.body ?? '{}') as { model: string }).model).toBe('deepseek-flash');
});
it('Writer 拒绝没有 src 的整理 batch；非法后项不会留下前项或提交', () => {
  const f = setup(); f.writer.ensureMemoryRepo(); const before = f.git('rev-parse', 'HEAD');
  expect(() => f.writer.applyMemoryBatch([], { by: 'yuan', message: 'consolidate: purpose', srcEventIds: [] })).toThrow('src_missing');
  expect(f.git('rev-parse', 'HEAD')).toBe(before);
});
it('purpose / verify 两份完整提示词快照，记忆与流水处于转义的数据块', () => {
  const input = { template: consolidationTemplate('purpose'), memory: [{ file: 'profile.md', text: '- 原文 <!-- m:01ABC -->' }], events: [] };
  const purpose = consolidationPrompt(input); const verify = consolidationPrompt({ ...input, template: consolidationTemplate('verify') });
  expect(purpose).not.toContain('写前先核原话'); expect(verify).toContain('写前先核原话');
  expect(purpose).toContain('&lt;!-- m:01ABC --&gt;');
  for (const prompt of [purpose, verify]) expect(prompt).toContain('条件只写一次：text 里已写清条件时，condition 留空');
  expect(purpose).toMatchSnapshot(); expect(verify).toMatchSnapshot();
});
it('500 切备用档，日志累计 token，失败不推进且不计当天成功次数', async () => {
  const f = setup(); const u = f.writer.user('默认中文'); f.config.models.fallback = { provider: 'local', model: 'backup' };
  f.fake.plan.push({ status: 500 }, { text: JSON.stringify({ actions: [add([u.event_id])] }), usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } });
  expect(await f.run()).toMatchObject({ status: 'ok' });
  expect(f.fake.requests.map(r => (JSON.parse(r.body) as { model: string }).model)).toEqual(['deepseek-flash', 'backup']);
  expect(f.ledger.db.prepare("SELECT model FROM consolidation_runs WHERE status='ok'").get()).toEqual({ model: 'fallback' }); expect(logs(f)).toContain('"tokens":20');
  const before = f.ledger.db.prepare('SELECT last_consolidated_seq FROM memory_progress').get();
  f.writer.user('下一批'); f.fake.plan.push({ status: 500 }, { status: 500 });
  expect(await f.run()).toMatchObject({ status: 'failed' }); expect(f.ledger.db.prepare('SELECT last_consolidated_seq FROM memory_progress').get()).toEqual(before);
  expect(f.ledger.db.prepare('SELECT status,COUNT(*) AS n FROM consolidation_runs GROUP BY status ORDER BY status').all()).toEqual([{ status: 'failed', n: 1 }, { status: 'ok', n: 1 }]);
});
it('同设备并发两次也只调一次模型；另一设备不会推进本设备', async () => {
  const f = setup(); const u = f.writer.user('中文');
  new MemoryWriter({ dataDir: f.dataDir, deviceId: 'phone', timezone: 'Asia/Shanghai' }).user('手机流水');
  respond(f, [add([u.event_id])]);
  const results = await Promise.all([f.run(), f.run()]); expect(results.map(r => r.status)).toEqual(['ok', 'noop']); expect(f.fake.requests).toHaveLength(1);
  expect(results[0]?.eventIds).toEqual([u.event_id]); expect(f.ledger.db.prepare('SELECT device_id FROM memory_progress').all()).toEqual([{ device_id: 'mac' }]);
});
it('batch 多文件后项校验失败，前项文件和 HEAD 完整不变；拒绝 delete', () => {
  const f = setup(); const u = f.writer.user('中文'); f.writer.ensureMemoryRepo(); const head = f.git('rev-parse', 'HEAD');
  const a = f.writer.readMemory('profile.md'); const b = f.writer.readMemory('preferences.md');
  const op = { type: 'add' as const, section: '偏好', status: 'stated' as const, text: '中文', src: [u.event_id], at: '2026-11-08' };
  const meta = { by: 'yuan' as const, message: 'consolidate: purpose', srcEventIds: [u.event_id] };
  expect(() => f.writer.applyMemoryBatch([{ file: 'profile.md', baseHash: a.hash, ops: [op] }, { file: 'preferences.md', baseHash: b.hash, ops: [{ ...op, src: ['evt-missing'] }] }], meta)).toThrow('src_unknown');
  expect(f.writer.readMemory('profile.md')).toEqual(a); expect(f.writer.readMemory('preferences.md')).toEqual(b); expect(f.git('rev-parse', 'HEAD')).toBe(head);
});
it('supersede 可跨文件引用新 id，所有文件仍只生成一个整理提交', async () => {
  const f = setup(); const u = f.writer.user('我已停止外贸');
  const old = f.writer.editMemory('profile.md', () => [{ type: 'add', section: '状态', status: 'stated', text: '正在做外贸', src: [u.event_id], at: '2026-11-07' }], { by: 'yuan', message: '预置', srcEventIds: [u.event_id] });
  respond(f, [{ op: 'supersede', id: old.itemIds[0], replacement: { ...add([u.event_id], '外贸停了'), kind: 'state', file: 'projects/trade.md' } }]);
  expect(await f.run()).toMatchObject({ status: 'ok' });
  const next = parseMemory(f.writer.readMemory('projects/trade.md').text).items[0];
  expect(parseMemory(f.writer.readMemory('profile.md').text).items[0]?.supersededBy).toBe(next?.id);
});
it('模型照抄注释写成 m:<id> 也能定位旧行（真跑 qwen3.8-flash 4 次整理都这样写）；未知 id 的 supersede 仍拒绝', async () => {
  const f = setup(); const u = f.writer.user('外贸停了');
  const old = f.writer.editMemory('profile.md', () => [{ type: 'add', section: '状态', status: 'stated', text: '正在做外贸', src: [u.event_id], at: '2026-11-07' },
    { type: 'add', section: '状态', status: 'stated', text: '住上海', src: [u.event_id], at: '2026-11-07' }], { by: 'yuan', message: '预置', srcEventIds: [u.event_id] });
  respond(f, [{ op: 'supersede', id: `m:${old.itemIds[0]}`, replacement: { ...add([u.event_id], '外贸停了'), kind: 'state', file: 'profile.md', section: '状态' } }, { op: 'keep', id: ` m:${old.itemIds[1]} ` }]);
  expect(await f.run()).toMatchObject({ status: 'ok', actions: { supersede: 1, keep: 1 } });
  const items = parseMemory(f.writer.readMemory('profile.md').text).items;
  expect(items.find(i => i.id === old.itemIds[0])?.supersededBy).toBe(items.find(i => i.text === '外贸停了')?.id);
  const g = setup(); const v = g.writer.user('新话'); respond(g, [{ op: 'supersede', id: 'm:NOPE', replacement: add([v.event_id], '新话') }]);
  expect(await g.run()).toMatchObject({ status: 'failed' });
});
it('手写无 id 的原文先分配 id 给模型，落盘只补注释；所有来源仍是既有原话', async () => {
  const f = setup(); const u = f.writer.user('开始整理'); f.writer.ensureMemoryRepo();
  appendFileSync(join(f.dataDir, 'memory/profile.md'), '## 手写\n- Banz 手写原字  \n'); respond(f, []);
  expect(await f.run()).toMatchObject({ status: 'ok' });
  expect(f.fake.requests[0]?.body).toMatch(/Banz 手写原字.*m:[0-9A-Z]+/);
  const text = f.writer.readMemory('profile.md').text; expect(text).toMatch(/- Banz 手写原字 {2}<!-- m:[0-9A-Z]+/);
  expect(parseMemory(text).items[0]).toMatchObject({ by: 'banz', text: 'Banz 手写原字 ', src: [] });
  expect(f.git('log', '-1', '--format=%B')).toContain(`src: ${u.event_id}`);
});
it('真实 SQLite 插入失败时 progress 同事务回滚，移除故障后从 commit 补账', async () => {
  const f = setup(); const u = f.writer.user('中文'); respond(f, [add([u.event_id])]);
  f.ledger.db.exec("CREATE TRIGGER crash_before_runs BEFORE INSERT ON consolidation_runs WHEN NEW.status='ok' BEGIN SELECT RAISE(ABORT,'模拟数据库崩溃'); END;");
  expect(await f.run()).toMatchObject({ status: 'failed' }); expect(f.ledger.db.prepare('SELECT * FROM memory_progress').all()).toEqual([]);
  const count = f.git('rev-list', '--count', 'HEAD'); f.ledger.db.exec('DROP TRIGGER crash_before_runs');
  expect(await f.run()).toMatchObject({ status: 'noop' }); expect(f.fake.requests).toHaveLength(1); expect(f.git('rev-list', '--count', 'HEAD')).toBe(count);
  expect(f.ledger.db.prepare('SELECT status FROM consolidation_runs').all()).toEqual([{ status: 'ok' }]);
});
it('B 的 HTTP status 读取真实 consolidated_today 和 last_consolidated_at，不修改既有 HTTP 文件', async () => {
  const f = setup(); const u = f.writer.user('中文'); respond(f, [add([u.event_id])]); const time = new Date();
  await f.run({ now: () => time });
  const { boardClient } = await import('./helpers.ts'); const client = await boardClient(f.dataDir, 8765, f.send);
  expect(await (await client('/api/memory/status')).json()).toMatchObject({ consolidated_today: 1, last_consolidated_at: time.toISOString(), memory_repo: true });
});
it('记忆任务模型超时默认 180 秒（真跑 qwen3.8-flash 整理思考可达 60 秒）；超时可注入，慢于上限才失败', async () => {
  expect(MEMORY_MODEL_TIMEOUT_MS).toBe(180_000);
  const slow = setup(); const u = slow.writer.user('默认中文'); const stuck = createGate();
  slow.fake.plan.push({ text: JSON.stringify({ actions: [add([u.event_id])] }), gate: stuck });
  expect(await slow.run({ timeoutMs: 150 })).toMatchObject({ status: 'failed' }); stuck.release();
  const ok = setup(); const v = ok.writer.user('默认中文'); const late = createGate();
  ok.fake.plan.push({ text: JSON.stringify({ actions: [add([v.event_id])] }), gate: late }); setTimeout(late.release, 300);
  expect(await ok.run({ timeoutMs: 5000 })).toMatchObject({ status: 'ok', actions: { add: 1 } });
});

it('整理失败：账本和结果里写得出原因，日志里有原始报错', async () => {
  const f = setup(); f.writer.user('默认中文'); f.fake.plan.push({ status: 500, error: '上游炸了-甲' });
  const byModel = await f.run();
  expect(byModel).toMatchObject({ status: 'failed', error: expect.stringContaining('模型没答上') });
  respond(f, [add([f.writer.user('默认中文').event_id])]);
  const byOther = await f.run({ afterCommit: () => { throw new Error('磁盘写坏了-乙'); } });
  // 别的错误只给一句固定的话，原因去日志里看。
  expect(byOther).toMatchObject({ status: 'failed', error: '出错了，原因在日志里' });
  const saved = f.ledger.db.prepare("SELECT error FROM consolidation_runs WHERE status='failed'").pluck().all() as string[];
  expect(saved.join('\n')).not.toContain('请检查模型配置或数据目录');
  expect(saved).toContain(byModel.error);
  // 出错日志按真实日期落盘，不跟整理用的假钟。
  const failed = readdirSync(join(f.dataDir, 'logs')).flatMap((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8').split('\n')).filter((l) => l.includes('consolidate_failed')).join('\n');
  expect(failed).toContain('上游炸了-甲');
  expect(failed).toContain('磁盘写坏了-乙');
});
