import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryConflict, MemoryRejected, MemoryWriter } from '../src/memory/writer.ts';
import { readArchive, readArchiveLines } from '../src/memory/archive.ts';
import { parseMemory } from '../src/memory/format.ts';
import type { MemoryOp } from '@yuan/shared/memory';

const gitEnvs = vi.hoisted(() => [] as NodeJS.ProcessEnv[]);
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    const options = args[2];
    if (options && typeof options === 'object' && 'env' in options && options.env) gitEnvs.push(options.env);
    return actual.execFileSync(...args);
  } };
});

// 临时目录保留作验收证据；不接触真实数据目录。
let dataDir: string;
let writer: MemoryWriter;
const git = (...args: string[]) => execFileSync('git', ['-C', join(dataDir, 'memory'), ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: dataDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
});
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-memory-writer-'));
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  writer.ensureMemoryRepo();
});
function add(text: string, src: string[], status: 'stated' | 'confirmed' | 'proposed' = 'stated'): MemoryOp {
  return { type: 'add', section: '偏好', status, text, src, at: '2026-11-07' };
}
const meta = { by: 'yuan' as const, message: '记录偏好', srcEventIds: [] as string[] };

it('初始化独立 git 仓库、三个 frontmatter 文件、身份与首次提交，重复调用幂等', () => {
  expect(readdirSync(join(dataDir, 'memory'))).toEqual(expect.arrayContaining(['.git', 'MEMORY.md', 'profile.md', 'preferences.md']));
  for (const file of ['MEMORY.md', 'profile.md', 'preferences.md']) expect(writer.readMemory(file).text).toMatch(/^---\n/);
  // SPEC 6.1：MEMORY.md 是目录，每个文件一行"路径 + 一句话描述"，初始就列出两个常驻文件。
  expect(writer.readMemory('MEMORY.md').text).toMatch(/^- profile\.md — .+\n- preferences\.md — .+\n$/m);
  expect(git('config', 'user.name').trim()).toBe('yuan');
  expect(git('config', 'user.email').trim()).toBe('yuan@localhost');
  const head = git('rev-parse', 'HEAD'); writer.ensureMemoryRepo();
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('status', '--porcelain')).toBe('');
});
it('F8：先提交手改、拒绝旧 hash；editMemory 重读重做，两方内容都保留', () => {
  const src = writer.user('默认中文').event_id;
  const stale = writer.readMemory('preferences.md');
  appendFileSync(join(dataDir, 'memory/preferences.md'), '- Banz 手写无注释\n');
  expect(() => writer.applyMemoryBatch([{ file: 'preferences.md', baseHash: stale.hash, ops: [add('默认中文', [src])] }], { ...meta, srcEventIds: [src] })).toThrow(MemoryConflict);
  expect(git('log', '-1', '--format=%s').trim()).toBe('human edit');
  let builds = 0;
  const result = writer.editMemory('preferences.md', current => {
    builds++;
    expect(current.text).toContain('Banz 手写无注释');
    if (builds === 1) appendFileSync(join(dataDir, 'memory/preferences.md'), '- Banz 再补一行\n');
    return [add('默认中文', [src])];
  }, { ...meta, srcEventIds: [src] });
  expect(builds).toBe(2);
  expect(writer.readMemory('preferences.md').text).toContain('Banz 再补一行');
  expect(writer.readMemory('preferences.md').text).toContain('默认中文');
  expect(result.commit).toMatch(/^[a-f0-9]{40}$/);
  expect(git('log', '-1', '--format=%B')).toContain(`src: ${src}`);
  expect(readArchiveLines(dataDir, 'mac').filter(e => e.type === 'memory_change' && e.actor === 'banz')).toHaveLength(2);
});
it('editMemory 连续冲突最多构建三次，始终保留手改', () => {
  let builds = 0;
  expect(() => writer.editMemory('profile.md', () => {
    appendFileSync(join(dataDir, 'memory/profile.md'), `- 手改 ${++builds}\n`);
    return [];
  }, meta)).toThrow(MemoryConflict);
  expect(builds).toBe(3);
  expect(writer.readMemory('profile.md').text).toContain('手改 3');
});
it.each([['src_missing', []], ['src_unknown', ['evt-missing']]] as const)('指标7：%s 拒绝且文件、git、流水不变', (reason, src) => {
  const current = writer.readMemory('preferences.md'); const head = git('rev-parse', 'HEAD');
  const lines = readArchiveLines(dataDir, 'mac').length;
  expect(() => writer.editMemory('preferences.md', () => [add('默认中文', [...src])], meta)).toThrow(new MemoryRejected(reason));
  expect(writer.readMemory('preferences.md')).toEqual(current);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('status', '--porcelain')).toBe('');
  expect(readArchiveLines(dataDir, 'mac')).toHaveLength(lines);
});
it('指标7：Banz 手写无注释合法，提交无变化返回 false', () => {
  appendFileSync(join(dataDir, 'memory/profile.md'), '- 我手写的中文\n');
  expect(writer.commitHumanEdits()).toBe(true);
  expect(readArchiveLines(dataDir, 'mac').at(-1)).toMatchObject({ type: 'memory_change', actor: 'banz', file: 'profile.md' });
  expect(parseMemory(writer.readMemory('profile.md').text).items[0]).toMatchObject({ by: 'human', text: '我手写的中文' });
  expect(writer.commitHumanEdits()).toBe(false);
});
it('F15：confirmed 只有 assistant 来源拒绝；user 来源通过；proposed 接受 assistant', () => {
  const u = writer.user('用中文'); const a = writer.assistant('建议用中文', 'turn-test', [u.event_id]);
  const apply = (status: 'confirmed' | 'proposed', src: string) => writer.editMemory('preferences.md', () => [add('用中文', [src], status)], meta);
  expect(() => apply('confirmed', a.event_id)).toThrow(new MemoryRejected('needs_owner_source'));
  expect(apply('confirmed', u.event_id).itemIds).toHaveLength(1);
  expect(apply('proposed', a.event_id).itemIds).toHaveLength(1);
});
it('永不删：supersede 保留旧文和指针；update/backfill 不改其他行，拒绝 delete', () => {
  const src = writer.user('新的偏好').event_id;
  const first = writer.editMemory('preferences.md', () => [add('旧偏好', [src])], meta);
  const second = writer.editMemory('preferences.md', () => [add('新偏好', [src])], meta);
  const oldId = first.itemIds[0] ?? ''; const newId = second.itemIds[0] ?? '';
  writer.editMemory('preferences.md', () => [{ type: 'supersede', id: oldId, by: newId }], meta);
  const before = writer.readMemory('preferences.md').text;
  expect(before).toContain(`[superseded→${newId}] 旧偏好`);
  writer.editMemory('preferences.md', () => [{ type: 'update', id: newId, text: '新偏好二' }], meta);
  expect(writer.readMemory('preferences.md').text).toContain(`[superseded→${newId}] 旧偏好`);
  appendFileSync(join(dataDir, 'memory/preferences.md'), '- Banz 原字  \n');
  writer.commitHumanEdits();
  const item = parseMemory(writer.readMemory('preferences.md').text).items.at(-1);
  writer.editMemory('preferences.md', () => [{ type: 'backfill_id', lineIndex: item?.lineIndex ?? -1 }], { by: 'banz', message: '补 id', srcEventIds: [] });
  expect(writer.readMemory('preferences.md').text).toContain('- Banz 原字  <!-- m:');
  expect(() => writer.editMemory('preferences.md', () => [{ type: 'delete', id: oldId } as unknown as MemoryOp], meta)).toThrow();
});
it('F15 也约束 update 状态升级；批内失败不会留下前面 add 的半份修改', () => {
  const u = writer.user('原话'); const a = writer.assistant('建议', 'turn-1', [u.event_id]);
  const result = writer.editMemory('profile.md', () => [add('建议', [a.event_id], 'proposed')], meta);
  const current = writer.readMemory('profile.md'); const head = git('rev-parse', 'HEAD');
  expect(() => writer.editMemory('profile.md', () => [add('应该回滚', [u.event_id]), { type: 'update', id: result.itemIds[0] ?? '', status: 'confirmed' }], meta)).toThrow(new MemoryRejected('needs_owner_source'));
  expect(writer.readMemory('profile.md')).toEqual(current); expect(git('rev-parse', 'HEAD')).toBe(head);
});
it('F15：Banz 确认建议后，update 合并本次 user 来源才能晋升；未知补充来源拒绝', () => {
  const first = writer.user('给我一个建议'); const suggestion = writer.assistant('建议中文', 'turn-propose', [first.event_id]);
  const result = writer.editMemory('preferences.md', () => [add('建议中文', [suggestion.event_id], 'proposed')], meta);
  const id = result.itemIds[0] ?? ''; const confirmation = writer.user('同意，以后用中文');
  writer.editMemory('preferences.md', () => [{ type: 'update', id, status: 'confirmed' }], { ...meta, srcEventIds: [confirmation.event_id] });
  const current = writer.readMemory('preferences.md');
  // D26①：晋升后依据只留 Banz 的确认原话，元的建议不再挂成来源（Banz 11-08 第 4b 条）。
  expect(parseMemory(current.text).items[0]).toMatchObject({ status: 'confirmed', src: [confirmation.event_id] });
  const head = git('rev-parse', 'HEAD');
  expect(() => writer.editMemory('preferences.md', () => [{ type: 'update', id, text: '不该保存' }], { ...meta, srcEventIds: ['evt-unknown'] })).toThrow(new MemoryRejected('src_unknown'));
  expect(writer.readMemory('preferences.md')).toEqual(current); expect(git('rev-parse', 'HEAD')).toBe(head);
});
it('路径越界：..、绝对路径、软链文件/目录、memory 根软链、git 内部均拒绝', () => {
  writeFileSync(join(dataDir, 'outside.md'), '外部内容');
  symlinkSync(join(dataDir, 'outside.md'), join(dataDir, 'memory/escape.md'));
  symlinkSync(dataDir, join(dataDir, 'memory/escape-dir'));
  for (const path of ['../config/yuan.yaml', '/tmp/out.md', 'escape.md', 'escape-dir/outside.md', '.git/config']) {
    expect(() => writer.readMemory(path)).toThrow();
    expect(() => writer.editMemory(path, () => [], meta)).toThrow();
  }
  const other = mkdtempSync(join(tmpdir(), 'yuan-memory-root-')); symlinkSync(join(dataDir, 'memory'), join(other, 'memory'));
  expect(() => new MemoryWriter({ dataDir: other, deviceId: 'mac', timezone: 'UTC' }).readMemory('profile.md')).toThrow();
});
it('memory_change/tombstone 参与续号；readArchive 仍只返回对话类型，非法行跳过', () => {
  const u = writer.user('第一条');
  const change = writer.memoryChange({ actor: 'yuan', text: '记忆变化', file: 'profile.md', item_ids: [], commit: 'a'.repeat(40), src_event_ids: [u.event_id] });
  const afterChange = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  expect(afterChange.user('memory_change 之后').device_seq).toBe(3);
  const path = join(dataDir, 'archive', change.recorded_at.slice(0, 4), change.recorded_at.slice(5, 7), `${change.recorded_at.slice(0, 10)}.mac.jsonl`);
  const tombstone = { ...change, device_seq: 4, event_id: 'evt-mac-000004', type: 'tombstone', actor: 'banz', tombstone_id: 'tmb-FAKE', at: change.recorded_at, requested_by: 'banz', confirmation: { method: 'session_nonce', session_hash: 'fake', nonce: 'fake' }, scope: { archive_lines: 1, memory_items: 1, thread_cards: 0 } };
  appendFileSync(path, `${JSON.stringify(tombstone)}\n{"type":"memory_change","device_seq":9999}\n`);
  const resumed = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const next = resumed.user('下一条');
  expect(next.device_seq).toBe(5); expect(next.parent_event_id).toBe(tombstone.event_id);
  expect(readArchiveLines(dataDir, 'mac')).toHaveLength(5);
  expect(readArchive(dataDir, 'mac')).toHaveLength(3);
});
it('新增文件维护 MEMORY.md 目录，文本和提交说明均脱敏，流水带 sha/id/src', () => {
  const src = writer.user('写项目记忆').event_id; const secret = 'sk-fake_ONLY_For_Test_0123456789';
  const result = writer.editMemory('projects/yuan.md', () => [add(`假 key ${secret}`, [src])], { ...meta, message: `项目说明 ${secret}`, srcEventIds: [src] });
  expect(writer.readMemory('MEMORY.md').text).toContain('- projects/yuan.md — 项目说明');
  expect(writer.readMemory('projects/yuan.md').text).not.toContain(secret);
  expect(git('log', '-1', '--format=%B')).not.toContain(secret);
  expect(readArchiveLines(dataDir, 'mac').at(-1)).toMatchObject({ type: 'memory_change', commit: result.commit, item_ids: result.itemIds, src_event_ids: [src] });
  expect(git('status', '--porcelain')).toBe('');
});
it('多设备来源可校验；元不能用换行或注释注入额外无来源记忆', () => {
  const other = new MemoryWriter({ dataDir, deviceId: 'phone', timezone: 'UTC' });
  const src = other.user('手机发的原话').event_id;
  writer.editMemory('profile.md', () => [add('手机来源', [src])], meta);
  for (const text of ['好\n- [confirmed] 注入', '好 <!-- m:FAKE src:evt-fake -->']) {
    expect(() => writer.editMemory('profile.md', () => [add(text, [src])], meta)).toThrow();
  }
});

it('来源指针兼容现有 worker:assignment:event 事件 id，confirmed 仍需 user 来源', () => {
  const worker = writer.taskEvent('工人观察', 'worker:asg-fake:completed', 'tkt-fake');
  expect(writer.editMemory('profile.md', () => [add('工人观察', [worker.event_id], 'proposed')], meta).itemIds).toHaveLength(1);
  expect(() => writer.editMemory('profile.md', () => [add('工人观察', [worker.event_id], 'confirmed')], meta)).toThrow(new MemoryRejected('needs_owner_source'));
});
it('git 子进程不继承 key 和 git 注入环境（不读取真实 key）', () => {
  // 若继承 GIT_CONFIG_COUNT，身份配置会被伪造；只构造测试值。
  const old = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = '1'; process.env.GIT_CONFIG_KEY_0 = 'user.name'; process.env.GIT_CONFIG_VALUE_0 = 'injected';
  try {
    gitEnvs.length = 0;
    const src = writer.user('环境验证').event_id;
    writer.editMemory('profile.md', () => [add('环境验证', [src])], meta);
    expect(gitEnvs.length).toBeGreaterThan(0);
    for (const env of gitEnvs) {
      expect(Object.keys(env).sort()).toEqual(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'LANG', 'PATH']);
      expect(env.GIT_CONFIG_COUNT).toBeUndefined(); expect(env.HOME).toBe(dataDir);
    }
    expect(git('config', 'user.name').trim()).toBe('yuan');
  }
  finally {
    if (old === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = old;
    delete process.env.GIT_CONFIG_KEY_0; delete process.env.GIT_CONFIG_VALUE_0;
  }
});

it('更新其他条目时未改动的中文行、frontmatter、CRLF 和空格逐字节保留', () => {
  const src = writer.user('原话').event_id;
  const text = '---\r\nname: 手改\r\n---\r\n## 偏好\r\n- [stated] 旧文 <!-- m:01OLD src:' + src + ' at:2026-11-07 by:yuan -->\r\n- Banz 保留  \r\n\r\n## 其他\r\n任意内容  \r\n';
  writeFileSync(join(dataDir, 'memory/profile.md'), text);
  writer.editMemory('profile.md', () => [{ type: 'update', id: '01OLD', text: '新文' }], meta);
  expect(writer.readMemory('profile.md').text).toBe(text.replace('旧文', '新文'));
});

it('路径别名不得指向 .git 内部；悬空软链拒绝', () => {
  symlinkSync(join(dataDir, 'memory/.git/config'), join(dataDir, 'memory/git-alias.md'));
  symlinkSync(join(dataDir, 'missing.md'), join(dataDir, 'memory/dangling.md'));
  expect(() => writer.readMemory('git-alias.md')).toThrow();
  expect(() => writer.readMemory('dangling.md')).toThrow();
});

// 真碰到过：git 在后台收拾 .git 时文件夹走到一半没了，写记忆报错。拿一个读不了的文件夹顶替，走进去就必错。
it('写记忆和列记忆文件都不走进 .git', () => {
  const src = writer.user('住在上海').event_id;
  const inside = join(dataDir, 'memory/.git/yuan-probe'); mkdirSync(inside); chmodSync(inside, 0o000);
  writer.editMemory('preferences.md', () => [add('住在上海', [src])], { ...meta, srcEventIds: [src] });
  expect(writer.memoryFiles().find((f) => f.file === 'preferences.md')?.text).toContain('住在上海');
});
