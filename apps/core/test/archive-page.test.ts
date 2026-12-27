import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { ArchiveResponse, ConversationsResponse } from '@yuan/shared';
import { boardClient, present, waitFor } from './helpers.ts';
import { boot, type Rig } from './conversations-rig.ts';

const archivePage = async (r: Rig) => (await r.json('/api/archive')).body as ArchiveResponse;
const group = (page: ArchiveResponse, kind: string) => page.groups.find((g) => g.kind === kind)?.items ?? [];
const archive = async (r: Rig, id: string) => expect((await r.json(`/api/conversations/${id}/archive`, 'POST', {})).status).toBe(204);
const restore = (r: Rig, kind: string, id: string) => r.json(`/api/archive/${kind}/${id}/restore`, 'POST', {});
const live = async (r: Rig) => ((await r.json('/api/conversations')).body as ConversationsResponse).conversations;
const pause = () => new Promise((done) => setTimeout(done, 15));

const direct = (r: Rig) => r.open({ kind: 'agent', agent: 'kimi', cwd: r.work });
/** 开一条旁聊；speak 为真就让主人说一句并等元答完。 */
async function side(r: Rig, parent: string, speak?: string) {
  const conv = await r.open({ kind: 'side', parent });
  if (speak) {
    if (parent === 'main') r.fake.plan.push({ text: '旁聊的答复' });
    await r.say(speak, conv.id);
    await waitFor(async () => (await r.replies(conv.id)).length === 1, 15000);
    await r.idle(conv.id);
  }
  return conv;
}
/** 直连对话说一句话，后面开旁聊才有东西可带。 */
async function spoken(r: Rig) {
  const conv = await direct(r);
  await r.say('看看这个仓库的结构', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length === 1, 15000);
  await r.idle(conv.id);
  return conv;
}
function addFile(r: Rig, id: string, name: string, task?: string) {
  const path = join(r.dir, name); writeFileSync(path, 'hi');
  const db = new Database(join(r.dir, 'ledger.db'));
  if (task) db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,'g','done','{}','x','x')").run(`t-${id}`, task);
  db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,2,?)').run(id, task ? `t-${id}` : null, path, name, `2026-01-0${id.slice(-1)}`);
  db.close();
  return path;
}

it('什么都没归档时归档页是空的', async () => {
  const r = await boot();
  expect(await archivePage(r)).toEqual({ groups: [] });
});

it('主线下说过话的旁聊归档后在「旁聊」组：没起名用主人第一句，note 是元的名字；起过名的用名字', async () => {
  const r = await boot();
  const a = await side(r, 'main', '旁聊问题：蓝色还是绿色');
  const b = await side(r, 'main', '另一句话');
  expect((await r.json(`/api/conversations/${b.id}`, 'PATCH', { title: '我起的名' })).status).toBe(200);
  await archive(r, a.id); await pause(); await archive(r, b.id);
  const items = group(await archivePage(r), 'side');
  expect(items.map((i) => [i.id, i.title, i.note])).toEqual([[b.id, '我起的名', '元'], [a.id, '旁聊问题：蓝色还是绿色', '元']]);
}, 60000);

it('主人一句没说过的旁聊归档后不进归档页', async () => {
  const r = await boot();
  const empty = await side(r, 'main');
  await archive(r, empty.id);
  expect(await archivePage(r)).toEqual({ groups: [] });
});

it('直连对话带两条旁聊一起归档：归档页只有「对话」一行；恢复后三条都回来，位置和置顶不变', async () => {
  const r = await boot();
  const conv = await spoken(r);
  const talked = await side(r, conv.id, '旁边问一句');
  const empty = await side(r, conv.id);
  await r.json(`/api/conversations/${conv.id}`, 'PATCH', { pinned: true });
  const before = (await live(r)).map((c) => [c.id, c.pinned, c.position]);
  await archive(r, conv.id);
  const page = await archivePage(r);
  expect(page.groups.map((g) => g.kind)).toEqual(['agent']);
  expect(page.groups[0]?.items).toEqual([expect.objectContaining({ id: conv.id, title: '看看这个仓库的结构', note: 'Kimi · work', agent: 'Kimi' })]);
  expect((await live(r)).map((c) => c.id)).toEqual(['main']);
  expect((await restore(r, 'agent', conv.id)).body).toEqual({ groups: [] });
  expect((await live(r)).map((c) => [c.id, c.pinned, c.position])).toEqual(before);
  expect((await live(r)).map((c) => c.id)).toEqual(expect.arrayContaining([conv.id, talked.id, empty.id]));
}, 60000);

it('直连对话还在时单独归档它下面说过话的旁聊：note 是那条对话的标题，恢复后回来', async () => {
  const r = await boot();
  const conv = await spoken(r);
  const talked = await side(r, conv.id, '旁边问一句');
  await archive(r, talked.id);
  expect(group(await archivePage(r), 'side').map((i) => [i.id, i.title, i.note])).toEqual([[talked.id, '旁边问一句', '看看这个仓库的结构']]);
  expect((await restore(r, 'side', talked.id)).body).toEqual({ groups: [] });
  expect((await live(r)).map((c) => c.id)).toContain(talked.id);
}, 60000);

it('先单独归档的旁聊不跟着上面那条对话回来；上面那条还归档着时恢复它 400', async () => {
  const r = await boot();
  const conv = await spoken(r);
  const early = await side(r, conv.id, '早收的旁聊');
  const late = await side(r, conv.id, '一起收的旁聊');
  await archive(r, early.id); await pause();
  await archive(r, conv.id);
  expect(group(await archivePage(r), 'side')).toEqual([]);
  const blocked = await restore(r, 'side', early.id);
  expect(blocked.status).toBe(400);
  expect(blocked.body).toEqual({ error: '先恢复它上面那条对话' });
  await restore(r, 'agent', conv.id);
  const ids = (await live(r)).map((c) => c.id);
  expect(ids).toEqual(expect.arrayContaining([conv.id, late.id]));
  expect(ids).not.toContain(early.id);
  expect(group(await archivePage(r), 'side').map((i) => i.id)).toEqual([early.id]);
  expect((await restore(r, 'side', early.id)).status).toBe(200);
  expect((await live(r)).map((c) => c.id)).toContain(early.id);
}, 60000);

it('kind 写错、id 不存在、kind 对不上都是 404「没有这条归档」', async () => {
  const r = await boot();
  const conv = await spoken(r);
  const talked = await side(r, conv.id, '旁边问一句');
  await archive(r, talked.id);
  for (const [kind, id] of [['nope', talked.id], ['side', 'nothing'], ['agent', talked.id], ['file', talked.id], ['agent', conv.id]]) {
    const res = await restore(r, kind as string, id as string);
    expect([kind, id, res.status, res.body]).toEqual([kind, id, 404, { error: '没有这条归档' }]);
  }
}, 60000);

it('文件：归档后不在任务的文档里但仍能读；归档页「文件」组有文件名和任务名；恢复后回来', async () => {
  const r = await boot();
  addFile(r, 'f1', 'out.txt', '做报告'); addFile(r, 'f2', 'solo.txt');
  const ids = async () => ((await r.json('/api/files')).body as { files: { id: string }[] }).files.map((f) => f.id);
  expect(await ids()).toEqual(['f2', 'f1']);
  expect((await r.json('/api/files/f1/archive', 'POST', {})).status).toBe(204);
  expect((await r.json('/api/files/f1/archive', 'POST', {})).status).toBe(404);
  expect(await ids()).toEqual(['f2']);
  expect(typeof ((await r.json('/api/files/f1')).body as { archived_at: string | null }).archived_at).toBe('string');
  const client = await boardClient(r.dir, r.core.port);
  const raw = await client('/api/files/f1/raw');
  expect([raw.status, await raw.text()]).toEqual([200, 'hi']);
  await pause();
  await r.json('/api/files/f2/archive', 'POST', {});
  expect(group(await archivePage(r), 'file').map((i) => [i.id, i.title, i.note])).toEqual([['f2', 'solo.txt', null], ['f1', 'out.txt', '做报告']]);
  expect((await restore(r, 'file', 'f1')).body).toEqual({ groups: [expect.objectContaining({ kind: 'file' })] });
  expect(await ids()).toEqual(['f1']);
  expect(((await r.json('/api/files/f1')).body as { archived_at: string | null }).archived_at).toBeNull();
  expect((await restore(r, 'file', 'f1')).status).toBe(404);
});

it('主人传来的文件归档回 404', async () => {
  const r = await boot();
  const path = join(r.dir, 'in.txt'); writeFileSync(path, 'hi');
  const db = new Database(join(r.dir, 'ledger.db'));
  db.prepare("INSERT INTO inbound_files (id,inbound_id,path,name,size,created_at) VALUES ('in1','m1',?,'in.txt',2,'x')").run(path);
  db.close();
  expect((await r.json('/api/files/in1/archive', 'POST', {})).status).toBe(404);
});

it('三类都有时组按 对话、旁聊、文件 排，组内新归档的在前', async () => {
  const r = await boot();
  const c1 = await spoken(r); const c2 = await spoken(r);
  const s1 = await side(r, 'main', '第一条旁聊'); const s2 = await side(r, 'main', '第二条旁聊');
  addFile(r, 'f1', 'a.txt'); addFile(r, 'f2', 'b.txt');
  await r.json('/api/files/f1/archive', 'POST', {}); await pause(); await r.json('/api/files/f2/archive', 'POST', {});
  await archive(r, s1.id); await pause(); await archive(r, s2.id);
  await archive(r, c1.id); await pause(); await archive(r, c2.id);
  const page = await archivePage(r);
  expect(page.groups.map((g) => [g.kind, g.label])).toEqual([['agent', '对话'], ['side', '旁聊'], ['file', '文件']]);
  expect(group(page, 'agent').map((i) => i.id)).toEqual([c2.id, c1.id]);
  expect(group(page, 'side').map((i) => i.id)).toEqual([s2.id, s1.id]);
  expect(group(page, 'file').map((i) => i.id)).toEqual(['f2', 'f1']);
}, 90000);

it('事件：恢复对话发 conversations.changed；文件归档和恢复发 settings.changed（key 是 archive）', async () => {
  const r = await boot();
  const client = await boardClient(r.dir, r.core.port);
  const ctl = new AbortController();
  const reader = present((await client('/api/stream', { signal: ctl.signal })).body).getReader();
  const events: { type: string; key?: string }[] = []; let buf = '';
  void (async () => { try { for (;;) { const c = await reader.read(); if (c.done) break; buf += new TextDecoder().decode(c.value);
    for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) { const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const type = /^event: (.*)$/m.exec(frame)?.[1]; const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (type && data) events.push({ type, key: (JSON.parse(data) as { key?: string }).key }); } } } catch { /* abort */ } })();
  const conv = await direct(r);
  await archive(r, conv.id);
  events.length = 0;
  await restore(r, 'agent', conv.id);
  await waitFor(() => events.some((e) => e.type === 'conversations.changed'));
  addFile(r, 'f1', 'a.txt');
  events.length = 0;
  await r.json('/api/files/f1/archive', 'POST', {});
  await waitFor(() => events.some((e) => e.type === 'settings.changed' && e.key === 'archive'));
  events.length = 0;
  await restore(r, 'file', 'f1');
  await waitFor(() => events.some((e) => e.type === 'settings.changed' && e.key === 'archive'));
  ctl.abort();
});
