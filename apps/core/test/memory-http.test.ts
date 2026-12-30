import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { isMemoryPath } from '../src/http/memory.ts';
import { createPairCode } from '../src/pairing.ts';
import { memoryFixture } from './memory-fixture.ts';
import { boardClient } from './helpers.ts';

it('挂载精确前缀，新GET接口不被既有SPA兜底吞掉', async () => {
  expect(['/api/memory/status', '/api/memory/edit', '/api/receipts'].map(isMemoryPath)).toEqual([true, true, true]);
  expect(['/api/memory', '/api/memory-other', '/api/receipts/extra', '/api/receiptsx', '/'].map(isMemoryPath)).toEqual([false, false, false, false, false]);
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const response = await client('/api/memory/status');
  expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toMatchObject({ injection_tokens: 0, injection_budget: 16000, truncated: [], last_consolidated_at: null, consolidated_today: 0, memory_repo: false });
});
it('无cookie 401，错Host/Origin 403，非JSON 415；撤销和过期cookie同样拒绝', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const base = 'http://yuan.localhost:8765';
  for (const path of ['/api/memory/status', '/api/receipts?thread_id=thr-main', '/api/memory/edit']) {
    expect((await f.send(base + path, { headers: { Host: 'yuan.localhost:8765' } })).status).toBe(401);
    expect((await f.send(base + path, { headers: { Host: 'evil.test' } })).status).toBe(403);
  }
  const validHeaders = { Host: 'yuan.localhost:8765', 'content-type': 'application/json' };
  expect((await f.send(base + '/api/memory/edit', { method: 'POST', headers: { ...validHeaders, Origin: 'http://evil.test' }, body: '{}' })).status).toBe(403);
  expect((await client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
  f.ledger.db.prepare("UPDATE board_sessions SET revoked_at='2026-01-01'").run();
  expect((await client('/api/memory/status')).status).toBe(401);
  f.ledger.db.prepare("UPDATE board_sessions SET revoked_at=NULL, expires_at='2026-01-01'").run();
  expect((await client('/api/receipts')).status).toBe(401);
});
it('整文件编辑：旧hash 409带当前hash，对上经Writer提交且审计by=banz，支持手写行/脱敏', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const before = f.writer.readMemory('profile.md'); const head = f.git('rev-parse', 'HEAD');
  const post = (body: object) => client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const conflict = await post({ file: 'profile.md', base_hash: '0'.repeat(64), text: '整文件新内容' });
  expect(conflict.status).toBe(409); expect(await conflict.json()).toEqual({ code: 'memory_conflict', hash: before.hash });
  expect(f.git('rev-parse', 'HEAD')).toBe(head);
  const saved = await post({ file: 'memory/profile.md', base_hash: before.hash, text: '---\nname: Banz\n---\n- Banz 手写的新内容\n' });
  expect(saved.status).toBe(200); expect(f.writer.readMemory('profile.md').text).toBe('---\nname: Banz\n---\n- Banz 手写的新内容\n');
  expect(f.git('rev-parse', 'HEAD')).not.toBe(head); expect(f.git('status', '--porcelain')).toBe('');
  expect(await saved.json()).toMatchObject({ hash: f.writer.readMemory('profile.md').hash, commit: expect.any(String) });
  const redact = await post({ file: 'profile.md', base_hash: f.writer.readMemory('profile.md').hash, text: '假测试key sk-fake_TEST_01234567890123456789' });
  expect(redact.status).toBe(200); expect(f.writer.readMemory('profile.md').text).toContain('已脱敏');
});
it('编辑越界400且不写入：..、绝对、eval、软链/隐藏路径、malformed body', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send); f.writer.ensureMemoryRepo();
  mkdirSync(join(f.dataDir, 'config'), { recursive: true }); writeFileSync(join(f.dataDir, 'config/other.md'), '不可改');
  symlinkSync(join(f.dataDir, 'config'), join(f.dataDir, 'memory/escape'));
  for (const file of ['memory/../config/other.md', '/etc/passwd', 'eval/personal.yaml', 'config/other.md', 'escape/other.md', '.git/config']) {
    const r = await client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, base_hash: '0'.repeat(64), text: '不可写' }) });
    expect(r.status, file).toBe(400);
  }
  expect((await client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' })).status).toBe(400);
});
it('与board一致：缺Origin时先检查会话，配对后缺Origin拒绝', async () => {
  const f = memoryFixture(); const base = 'http://yuan.localhost:8765';
  const headers = { Host: 'yuan.localhost:8765', 'Content-Type': 'application/json' };
  const noSession = await f.send(base + '/api/memory/edit', { method: 'POST', headers, body: '{}' });
  expect(noSession.status).toBe(401);
  const pair = await f.send(base + '/api/pair', { method: 'POST', headers: { ...headers, Origin: base }, body: JSON.stringify({ code: createPairCode(f.dataDir).code }) });
  const cookie = pair.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(pair.status).toBe(200);
  expect((await f.send(base + '/api/memory/edit', { method: 'POST', headers: { ...headers, Cookie: cookie }, body: '{}' })).status).toBe(403);
});
it('新增记忆文件经Writer替换时同步维护目录；相同内容不重复提交', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const before = f.writer.readMemory('projects/new.md');
  const edit = (baseHash: string) => client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: 'projects/new.md', base_hash: baseHash, text: '- Banz 手写项目事实\n' }) });
  expect((await edit(before.hash)).status).toBe(200);
  expect(f.writer.readMemory('MEMORY.md').text).toContain('projects/new.md');
  const head = f.git('rev-parse', 'HEAD');
  expect((await edit(f.writer.readMemory('projects/new.md').hash)).status).toBe(200);
  expect(f.git('rev-parse', 'HEAD')).toBe(head);
});
it('GET /api/memory/file：读到磁盘上的原文，拿它的 hash 能存；文件还没有时是空文本，拿 hash 能新建', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const edit = (file: string, base_hash: string, text: string) => client('/api/memory/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, base_hash, text }) });
  const get = async (file: string) => (await client(`/api/memory/file?file=${file}`)).json() as Promise<{ text: string; hash: string }>;
  const disk = f.writer.readMemory('profile.md');
  expect(await get('profile.md')).toEqual({ text: disk.text, hash: disk.hash });
  expect((await edit('profile.md', disk.hash, '- Banz 改过的\n')).status).toBe(200);
  expect((await get('profile.md')).text).toBe('- Banz 改过的\n');
  const empty = await get('projects/fresh.md');
  expect(empty.text).toBe('');
  expect((await edit('projects/fresh.md', empty.hash, '- 新建的\n')).status).toBe(200);
  expect((await get('projects/fresh.md')).text).toBe('- 新建的\n');
});
it('GET /api/memory/file 越界、缺参数、不是 .md 都 400', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  for (const q of ['?file=../x.md', '', '?file=profile.txt']) {
    const r = await client(`/api/memory/file${q}`);
    expect(r.status, q).toBe(400);
    expect(await r.json()).toEqual({ error: '记忆路径越界' });
  }
});
