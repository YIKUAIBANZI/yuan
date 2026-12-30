import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { learn, settleLearned } from '../../src/dream/learned.ts';
import { consolidate, recoverConsolidation } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { breakLedger, forgetRig } from './memory-forget-rig.ts';
import { boardClient, present } from '../helpers.ts';

vi.setConfig({ testTimeout: 30000 });
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

async function consolidatedThenForgotten() {
  const f = forgetRig();
  f.writer.replaceMemory('profile.md', f.writer.readMemory('profile.md').hash, '- 暗号甲 <!-- m:OLD src: at:2026-11-07 by:banz -->\n');
  const u = f.writer.user('默认用中文');
  f.fake.plan.push({ text: JSON.stringify({ actions: [{ op: 'add', kind: 'preference', file: 'preferences.md', section: '偏好', status: 'stated', text: '默认中文', src: [u.event_id] }] }) });
  const run = await consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
  expect(run.status).toBe('ok');
  const resolves = (sha: string) => { try { f.git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; } };
  expect(resolves(run.commit as string)).toBe(true);
  const id = learn(f.ledger, { kind: 'memory_consolidated', artifact: `memory:${run.commit}`, line: '整理了一次记忆', action: 'undo' });
  f.forget(['暗号甲']);
  return { ...f, id, resolves };
}

test('忘掉改写历史后，账本里记的整理提交号仍然找得到', async () => {
  const f = await consolidatedThenForgotten();
  const rows = f.ledger.db.prepare("SELECT commit_sha AS s FROM consolidation_runs WHERE commit_sha IS NOT NULL").all() as { s: string }[];
  expect(rows).toHaveLength(1);
  expect(rows.map(r => f.resolves(r.s))).toEqual([true]);
});

test('忘掉以后点撤整理，给出结果而不是抛错', async () => {
  const f = await consolidatedThenForgotten();
  expect(() => settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, f.id, 'undo')).not.toThrow();
});

test.fails('记忆提交失败一次后用同一个操作号重做，只有一条且作者是元', () => {
  const f = forgetRig(); const src = f.heard('记住我喝美式').event_id;
  const remember = () => f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '偏好', status: 'stated', text: '喝美式', src: [src], at: '2026-11-07' }], { by: 'yuan', message: 'remember', srcEventIds: [src], opId: 'op-1' });
  const bin = mkdtempSync(join(tmpdir(), 'prop-git-'));
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = commit ] && exit 1; done\nexec ${realGit} "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  try { expect(remember).toThrow(); } finally { process.env.PATH = path; }
  remember();
  expect({
    items: parseMemory(f.writer.readMemory('preferences.md').text).items.filter(i => i.text === '喝美式').length,
    blamedOwner: readArchiveLines(f.dataDir).filter(e => e.type === 'memory_change' && e.actor === 'banz').length,
  }).toEqual({ items: 1, blamedOwner: 0 });
});

/** 整理两次，各记一条能撤的。先放两句和整理无关的话，拿来忘。 */
async function twice() {
  const f = forgetRig();
  f.writer.replaceMemory('profile.md', f.writer.readMemory('profile.md').hash, '- 暗号甲 <!-- m:OLD1 src: at:2026-11-07 by:banz -->\n- 暗号乙 <!-- m:OLD2 src: at:2026-11-07 by:banz -->\n');
  const once = async (said: string, text: string) => {
    const u = f.writer.user(said); f.ledger.recordUser(u);
    f.fake.plan.push({ text: JSON.stringify({ actions: [{ op: 'add', kind: 'preference', file: 'preferences.md', section: '偏好', status: 'stated', text, src: [u.event_id] }] }) });
    const run = await consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
    expect(run.status).toBe('ok');
    return learn(f.ledger, { kind: 'memory_consolidated', artifact: `memory:${run.commit}`, line: '整理了一次记忆', action: 'undo' });
  };
  const older = await once('默认用中文', '默认中文'); const newer = await once('早上喝美式', '喝美式');
  const client = await boardClient(f.dataDir, 8765, f.send);
  const button = async () => ((await (await client('/api/memory/status')).json()) as { undo: number | null }).undo;
  const kept = () => parseMemory(f.writer.readMemory('preferences.md').text).items.map(i => i.text).filter(t => t === '默认中文' || t === '喝美式');
  const undo = (id: number) => settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, 'undo');
  return { ...f, older, newer, button, kept, undo };
}

test('忘掉无关的话、连忘两次，撤的按钮还在，两次整理各撤各的', async () => {
  const f = await twice();
  expect(await f.button()).toBe(f.newer);
  for (const term of ['暗号甲', '暗号乙']) {
    f.forget([term]); recoverConsolidation(f);
    expect(await f.button()).toBe(f.newer);
  }
  // 撤后一次只少后一次那条，没和早一次串号。
  expect(f.undo(f.newer)).toEqual({ ok: true });
  expect(f.kept()).toEqual(['默认中文']);
  expect(f.undo(f.older)).toEqual({ ok: true });
  expect(f.kept()).toEqual([]);
});

test('忘掉最近那次整理引的话：按钮不出现，也不退回去撤更早的；更早的点名还能撤', async () => {
  const f = await twice();
  f.forget(['早上喝美式']);
  for (const beat of [0, 1]) {
    if (beat) recoverConsolidation(f);
    expect(await f.button()).toBeNull();
    expect(f.undo(f.newer)).toMatchObject({ status: 409 });
  }
  expect(f.undo(f.older)).toEqual({ ok: true });
  expect(f.kept()).not.toContain('默认中文');
});

test('忘到记账那步断掉，下一拍对上号，撤照样能用', async () => {
  const f = await twice();
  const restore = breakLedger(f.ledger.db, 'UPDATE ON consolidation_runs');
  expect(() => f.forget(['暗号甲'])).toThrow();
  restore();
  recoverConsolidation(f);
  expect(await f.button()).toBe(f.newer);
  expect(f.undo(f.newer)).toEqual({ ok: true });
  expect(f.kept()).toEqual(['默认中文']);
});

const add = (text: string, src: string, section = '偏好') => ({ op: 'add', kind: 'preference', file: 'preferences.md', section, status: 'stated', text, src: [src] });
type Night = (f: ReturnType<typeof forgetRig>, said: (text: string) => string, idOf: (text: string) => string) => object[];

/** 让改写历史那一步抛错。 */
function breakHistory(f: ReturnType<typeof forgetRig>): () => void {
  const repo = f.writer['repo'];
  const spy = vi.spyOn(repo, 'forgetFilterHistory').mockImplementationOnce(() => { throw new Error('injected'); });
  return () => spy.mockRestore();
}

/** 先写几行手写的，跑几次整理；撤的是最后一次。 */
async function nights(plan: Night[], human = '') {
  const f = forgetRig();
  if (human) f.writer.replaceMemory('preferences.md', f.writer.readMemory('preferences.md').hash, f.writer.readMemory('preferences.md').text + human);
  const items = () => parseMemory(f.writer.readMemory('preferences.md').text).items;
  const texts = () => items().map(i => i.text).sort();
  let id = 0; let before: { id: string | undefined; text: string }[] = [];
  for (const night of plan) {
    before = items().map(i => ({ id: i.id, text: i.text }));
    const actions = night(f, text => f.heard(text).event_id, text => present(present(items().find(i => i.text === text)).id));
    f.fake.plan.push({ text: JSON.stringify({ actions }) });
    const run = await consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
    expect(run.status).toBe('ok');
    id = learn(f.ledger, { kind: 'memory_consolidated', artifact: `memory:${run.commit}`, line: '整理了一次记忆', action: 'undo' });
  }
  const client = await boardClient(f.dataDir, 8765, f.send);
  const button = async () => ((await (await client('/api/memory/status')).json()) as { undo: number | null }).undo;
  const undo = () => settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, 'undo');
  return { ...f, id, before, items, texts, button, undo };
}

/** 忘掉以后：按钮在，点了就回到那次整理之前、去掉忘掉时删的那些条目（连旧版本）；那次什么都没剩就没有按钮。删掉的永远不回来。 */
const cases: { name: string; plan: Night[]; human?: string; term: string; undoable: boolean }[] = [
  { name: '新开的小节名带忘掉的词', term: '健身', undoable: true, plan: [
    (_f, said) => [add('早睡', said('早睡'), '作息')], (_f, said) => [add('每周三次', said('每周三次'), '健身')]] },
  { name: '早就有的小节名带忘掉的词', term: '健身', undoable: true, plan: [
    (_f, said) => [add('每周三次', said('每周三次'), '健身')], (_f, said) => [add('晚上去', said('改成晚上去'), '健身')]] },
  { name: '旁边缩进的手写行带忘掉的词', human: '## 偏好\n  - 西瓜要冰的\n', term: '西瓜', undoable: true, plan: [(_f, said) => [add('早睡', said('早睡'))]] },
  { name: 'CRLF、末行没换行的裸行带忘掉的词', human: '## 偏好\r\n- 手写甲\r\n西瓜裸行\r\n- 末行西瓜', term: '西瓜', undoable: true, plan: [(_f, said) => [add('早睡', said('早睡'))]] },
  { name: '同一次整理记了两条，忘后一条', term: '咖啡', undoable: true, plan: [(_f, said) => [add('默认中文', said('默认用中文')), add('喝美式', said('早上喝咖啡'))]] },
  { name: '同一次整理记了两条，忘前一条', term: '用中文', undoable: true, plan: [(_f, said) => [add('默认中文', said('默认用中文')), add('喝美式', said('早上喝咖啡'))]] },
  { name: '改写过的条目被忘掉，旧版本不回来', term: '胰岛素', undoable: false, plan: [
    (_f, said) => [add('有糖尿病', said('我有糖尿病'), '身体')],
    (_f, said, idOf) => [{ op: 'update', id: idOf('有糖尿病'), text: '有糖尿病，在打胰岛素', src: [said('开始打胰岛素了')] }]] },
  { name: '取代旧条目的新条目被忘掉，旧条目不回来', term: '北京', undoable: false, plan: [
    (_f, said) => [add('住上海', said('我住上海'))],
    (_f, said, idOf) => [{ op: 'supersede', id: idOf('住上海'), replacement: add('住北京', said('我搬到北京了')) }]] },
  { name: '改写的那条被忘掉，同一次记的另一条照常撤', term: '胰岛素', undoable: true, plan: [
    (_f, said) => [add('有糖尿病', said('我有糖尿病'))],
    (_f, said, idOf) => [{ op: 'update', id: idOf('有糖尿病'), text: '有糖尿病，在打胰岛素', src: [said('开始打胰岛素了')] }, add('早睡', said('早睡'))]] },
];

test.each(cases)('忘掉以后撤整理：$name', async ({ plan, human, term, undoable }) => {
  const f = await nights(plan, human);
  const was = f.items();
  f.forget([term]);
  const deleted = was.filter(w => !f.items().some(i => i.id === w.id));
  recoverConsolidation(f);
  if (undoable) {
    expect(await f.button()).toBe(f.id);
    expect(f.undo()).toEqual({ ok: true });
    expect(f.texts()).toEqual(f.before.filter(b => !deleted.some(d => d.text === b.text || (b.id !== undefined && d.id === b.id))).map(b => b.text).sort());
  } else {
    expect(await f.button()).toBeNull();
    expect(f.undo()).toMatchObject({ status: 409 });
    for (const { text } of deleted) expect(f.texts()).not.toContain(text);
  }
  expect(f.writer.readMemory('preferences.md').text).not.toContain(term);
  expect(f.git('log', '-p', '--all')).not.toContain(term);
});

test('忘掉的词撞上旧墓碑里的哈希：墓碑还在，只擦字', async () => {
  const f = await nights([(_f, said) => [add('早睡', said('早睡'))]]);
  f.heard('甲乙丙'); f.forget(['甲乙丙']);
  const stones = () => readFileSync(join(f.dataDir, 'memory/.tombstones.jsonl'), 'utf8').trim().split('\n');
  const hash = (JSON.parse(present(stones()[0])) as { confirmation: { nonce_hash: string } }).confirmation.nonce_hash.slice(5, 13);
  f.forget([hash]);
  expect(stones()).toHaveLength(2);
  expect(stones()[0]).toContain('[已忘掉]');
  expect(f.git('show', 'HEAD:.tombstones.jsonl')).toContain('[已忘掉]');
});

test('隔了几天再忘一次照样成功，撤的按钮还在', async () => {
  const f = await nights([(_f, said) => [add('默认中文', said('默认用中文'))]]);
  f.heard('西瓜很甜'); f.heard('苹果很脆');
  f.forget(['西瓜很甜']);
  // filter-repo 按这个标记的时间决定要不要停下来问。
  const ran = join(f.dataDir, 'memory/.git/filter-repo/already_ran');
  expect(existsSync(ran)).toBe(true);
  const old = new Date(Date.now() - 3 * 864e5); utimesSync(ran, old, old);
  f.forget(['苹果很脆']);
  expect(await f.button()).toBe(f.id);
  expect(f.undo()).toEqual({ ok: true });
  expect(f.texts()).toEqual([]);
});

test('忘到改完历史之后的某一步才失败：不等下一拍，撤照样能用', async () => {
  // 要忘的字比那次整理早进历史，改写后整理的提交号才会变。
  const f = await nights([(_f, said) => [add('默认中文', said('默认用中文'))]], '- 西瓜很甜\n');
  f.ledger.db.prepare("INSERT INTO brain_sessions(brain,channel,session_id,updated_at) VALUES('claude','c','s','2026-11-07')").run();
  const restore = breakLedger(f.ledger.db, 'DELETE ON brain_sessions');
  expect(() => f.forget(['西瓜很甜'])).toThrow();
  restore();
  expect(await f.button()).toBe(f.id);
  expect(f.undo()).toEqual({ ok: true });
  expect(f.texts()).toEqual([]);
});

test('记的提交已经不在了：报 git 的原始错误，不说成又改过', async () => {
  const f = forgetRig();
  expect(() => f.writer.revertConsolidation('a'.repeat(40))).toThrow(/cat-file/);
});

// 还没修：改历史那一步失败后重跑时，条目已经不在文件里，拿不到编号，旧版本留在历史里。
test.fails('忘到改历史那步失败、重跑以后，撤整理带不回删掉的那条的旧版本', async () => {
  const f = await nights([
    (_f, said) => [add('有糖尿病', said('我有糖尿病'))],
    (_f, said, idOf) => [{ op: 'update', id: idOf('有糖尿病'), text: '有糖尿病，在打胰岛素', src: [said('开始打胰岛素了')] }],
  ]);
  const restore = breakHistory(f);
  expect(() => f.forget(['胰岛素'])).toThrow();
  restore();
  f.forget(['胰岛素']);
  try { f.undo(); } catch { /* 撤不撤得成都行，只看旧版本回没回来 */ }
  expect(f.texts()).toEqual([]);
});

// 还没修：整理新开的小节名不带忘掉的词时，历史里还剩这一行，按钮就还在。
test.fails('那次整理记的全忘掉了，只新开的小节名剩着，也没有撤的按钮', async () => {
  const f = await nights([(_f, said) => [add('喝美式', said('我喝美式'), '饮食')]]);
  f.forget(['美式']);
  expect(await f.button()).toBeNull();
});
