import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView, Ticket } from '@yuan/shared';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { CONFIRM_METHOD, cookieName, MAX_PAIR_FAILURES, SESSION_TTL_MS } from '../src/http/board.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { Ledger } from '../src/ledger/db.ts';
import { readArchive } from '../src/memory/archive.ts';
import { createPairCode, clearPairCode, ensureSecretsDir, normalizeCode, PAIR_CODE_TTL_MS, readPairCode } from '../src/pairing.ts';
import { createCore } from '../src/start.ts';
import { yuanCommand } from '../src/command.ts';
import * as pairing from '../src/pairing.ts';
import { present, saveConfig, testConfig, waitFor, testWorkers } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

let dataDir: string;
let core: Awaited<ReturnType<typeof createCore>> | undefined;
let ledger: Ledger | undefined;
let output: string[];
let secrets: string[];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const pairFile = () => join(dataDir, 'secrets/pair-code.json');
// 真 core 用它自己的端口；进程内的 app 固定 7788。
const COOKIE = () => cookieName(core?.port ?? 7788);
function newCode(now?: number) {
  const result = createPairCode(dataDir, now); secrets.push(result.code, normalizeCode(result.code)); return result;
}
function scan() {
  for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
    const bytes = readFileSync(join(entry.parentPath, entry.name));
    for (const secret of secrets) expect(bytes.includes(Buffer.from(secret))).toBe(false);
  }
  for (const secret of secrets) expect(output.join('\n').includes(secret)).toBe(false);
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-m3-security-')); output = []; secrets = [];
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dataDir, config);
});
afterEach(async () => {
  try { scan(); }
  finally {
    try { await core?.close(); core = undefined; ledger?.close(); ledger = undefined; scan(); }
    finally { vi.restoreAllMocks(); rmSync(dataDir, { recursive: true, force: true }); }
  }
});

it('pair 单元：格式、规范化、五分钟、600 与只存哈希，新码覆盖旧码', () => {
  const now = Date.now(); const first = newCode(now);
  expect(first.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  expect(normalizeCode(` \t${first.code.toLowerCase()}\n`)).toBe(first.code.replace('-', ''));
  expect(Date.parse(first.expiresAt)).toBe(now + PAIR_CODE_TTL_MS);
  expect(platform.files.sealed(statSync(pairFile()), 0o600)).toBe(true);
  expect(readPairCode(dataDir)).toEqual({ hash: sha(normalizeCode(first.code)), expires_at: first.expiresAt });
  const second = newCode(); expect(readPairCode(dataDir)?.hash).toBe(sha(normalizeCode(second.code)));
  expect(readdirSync(join(dataDir, 'secrets'))).toEqual(['pair-code.json']);
  clearPairCode(dataDir); clearPairCode(dataDir); expect(readPairCode(dataDir)).toBeUndefined();
});
const invalidPair = (kind: string) => {
  newCode(); const target = join(dataDir, 'target');
  if (kind === 'mode') chmodSync(pairFile(), 0o644);
  if (kind === 'symlink') { unlinkSync(pairFile()); writeFileSync(target, '保留'); symlinkSync(target, pairFile()); }
  if (kind === 'json') writeFileSync(pairFile(), '{');
  if (kind === 'fields') writeFileSync(pairFile(), JSON.stringify({ hash: 'x', expires_at: 1 }));
  if (kind === 'expiry') writeFileSync(pairFile(), JSON.stringify({ hash: '0'.repeat(64), expires_at: '无效日期' }));
  if (kind === 'owner') {
    const original = present(process.getuid)();
    vi.spyOn(process, 'getuid').mockReturnValueOnce(original).mockReturnValueOnce(original + 1);
  }
  expect(readPairCode(dataDir)).toBeUndefined(); expect(existsSync(pairFile())).toBe(false);
  if (kind === 'symlink') expect(readFileSync(target, 'utf8')).toBe('保留');
};
it.each(['symlink', 'json', 'fields', 'expiry'])('pair 文件 %s 无效即删除，软链不改目标', invalidPair);
// 权限位和属主只有 Mac 认。
it.skipIf(platform.info.os === 'windows').each(['mode', 'owner'])('pair 文件 %s 无效即删除', invalidPair);
it('pair 文件非普通文件且删不掉就抛错；clear 的其他错误不吞掉', () => {
  mkdirSync(pairFile()); expect(() => readPairCode(dataDir)).toThrow(); expect(() => clearPairCode(dataDir)).toThrow();
});
const unsafeSecrets = (kind: string) => {
  const dir = join(dataDir, 'secrets');
  if (kind === 'mode') chmodSync(dir, 0o755);
  if (kind === 'symlink') { rmSync(dir, { recursive: true }); symlinkSync(join(dataDir, 'config'), dir); }
  if (kind === 'file') { rmSync(dir, { recursive: true }); writeFileSync(dir, '占位'); }
  if (kind === 'owner') vi.spyOn(process, 'getuid').mockReturnValue(present(process.getuid)() + 1);
  expect(() => ensureSecretsDir(dataDir)).toThrow('secrets 目录不安全'); expect(() => createPairCode(dataDir)).toThrow();
};
it.each(['symlink', 'file'])('secrets %s 不安全则拒绝', unsafeSecrets);
it.skipIf(platform.info.os === 'windows').each(['mode', 'owner'])('secrets %s 不安全则拒绝', unsafeSecrets);
it('secrets 缺失时以 700 创建；Router 不能接触安全表或写审批', () => {
  rmSync(join(dataDir, 'secrets'), { recursive: true }); ensureSecretsDir(dataDir);
  expect(platform.files.sealed(statSync(join(dataDir, 'secrets')), 0o700)).toBe(true);
  for (const name of ['tools/tasks', 'yuan', 'view']) {
    const source = readFileSync(fileURLToPath(new URL(`../src/agent/${name}.ts`, import.meta.url)), 'utf8');
    for (const forbidden of ['accepted_at', 'card_nonces', 'board_sessions', 'board_audit', 'INTO approvals', 'UPDATE approvals']) expect(source).not.toContain(forbidden);
  }
});
// 上一条禁的是 tools/tasks.ts 直接碰验收和审计；验收走 ledger/accept.ts，聊天里那句话对不上就一个字都不写。
it('accept_task：asked 对不上主人说过的话，不写 accepted_at，也不写审计', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-accept-')); const ledger = new Ledger(d);
  try {
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('t1','任务','目标','ended','done','{}','x','x')").run();
    const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
    const workers = testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } });
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', wake() {}, updated() {} }).find(t => t.name === 'accept_task'));
    const out = (await tool.execute('call', { ticket_id: 't1', asked: '他没说过这句话' })).details as { ok: boolean; code: string };
    expect(out).toMatchObject({ ok: false, code: 'asked_not_found' });
    expect(ledger.db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get('t1')).toEqual({ accepted_at: null });
    expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM board_audit').get()).toEqual({ n: 0 });
  } finally { ledger.close(); rmSync(d, { recursive: true, force: true }); }
});

type Result = { status: number; headers: IncomingHttpHeaders; text: string; json: <T>() => T };
async function request(path: string, options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string | undefined> } = {}): Promise<Result> {
  const port = present(core).port; const method = options.method ?? 'GET';
  const rawHeaders: Record<string, string | undefined> = { Host: `yuan.localhost:${port}`, ...(method !== 'GET' && { Origin: `http://yuan.localhost:${port}`, 'Content-Type': 'application/json' }), ...(options.cookie && { Cookie: options.cookie }), ...options.headers };
  const headers = Object.fromEntries(Object.entries(rawHeaders).filter(([, value]) => value !== undefined));
  return new Promise((resolve, reject) => {
    const req = nodeRequest({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: present(res.statusCode), headers: res.headers, text, json: <T>() => JSON.parse(text) as T })); res.on('error', reject);
    });
    req.on('error', reject); req.end(typeof options.body === 'string' ? options.body : options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}
async function pair() {
  const { code } = newCode(); const response = await request('/api/pair', { method: 'POST', body: { code } });
  expect(response.status).toBe(200); const cookie = present(response.headers['set-cookie']?.[0]).split(';')[0];
  const token = present(cookie).slice(`${COOKIE()}=`.length); secrets.push(token);
  return { cookie: present(cookie), id: response.json<{ session_id: string }>().session_id, response, code, token };
}
function ticket(id: string, outcome: 'done' | 'end' = 'done', status = 'ended') {
  const db = present(ledger).db; const at = '2026-01-01T00:00:00.000Z';
  db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, `任务 ${id}`, '目标', status, outcome, '{}', at, at);
  db.prepare('INSERT INTO sessions (id,worker,node_id,created_at) VALUES (?,?,?,?)').run(`ses-${id}`, 'fake', 'mac', at);
  db.prepare('INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,?)').run(`asg-${id}`, id, `ses-${id}`, 'fake', 'mac', 'completed');
}
const currentTicket = (id: string) => present(ledger).db.prepare('SELECT * FROM tickets WHERE id=?').get(id) as Ticket;
async function nonce(cookie: string, id: string) {
  const response = await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'accepted', card_id: id } });
  expect(response.status).toBe(200); const result = response.json<{ nonce: string; action_digest: string }>(); secrets.push(result.nonce); return result;
}
function accept(cookie: string, id: string, value: string, confirmMethod = CONFIRM_METHOD) {
  return request(`/api/privileged/tasks/${id}/accepted`, { method: 'POST', cookie, body: { nonce: value, confirm_method: confirmMethod } });
}
function invalidNonce(response: Result) { expect(response.status).toBe(409); expect(response.json()).toEqual({ code: 'nonce_invalid' }); }

const readPaths = ['/api/messages', '/api/tasks', '/api/worker-events?after=0', '/api/meta', '/api/stream', '/api/session', '/api/privileged/nonces', '/api/unknown', '/api', '/%61pi/tasks'];
async function unreadable(send: (path: string, method: string, cookie?: string) => Promise<{ status: number; text: () => Promise<string> }>, paired: () => Promise<{ id: string; cookie: string }>) {
  ticket('不能泄漏的标题'); const title = currentTicket('不能泄漏的标题').title;
  const revoked = await paired(); const expired = await paired(); const db = present(ledger).db;
  db.prepare('UPDATE board_sessions SET revoked_at=? WHERE id=?').run(new Date().toISOString(), revoked.id);
  db.prepare('UPDATE board_sessions SET expires_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), expired.id);
  for (const cookie of [undefined, `${COOKIE()}=invalid`, revoked.cookie, expired.cookie]) for (const path of readPaths) for (const method of ['GET', 'HEAD']) {
    const response = await send(path, method, cookie);
    expect(response.status, `${method} ${path}`).toBe(401);
    expect(await response.text()).not.toContain(title);
  }
  const root = await send('/', 'GET'); expect(root.status).toBe(200); expect(await root.text()).not.toContain(title);
}
async function rawRequest(headers: string[], version = '1.1'): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(present(core).port, '127.0.0.1'); let text = '';
    socket.setTimeout(2000, () => { socket.destroy(new Error('原始 HTTP 超时')); });
    socket.setEncoding('utf8'); socket.on('data', (chunk: string) => { text += chunk; }); socket.on('error', reject);
    socket.on('end', () => resolve({ status: Number(/^HTTP\/1\.[01] (\d+)/.exec(text)?.[1]), text }));
    socket.on('connect', () => socket.write(`GET /api/tasks HTTP/${version}\r\n${headers.join('\r\n')}\r\nConnection: close\r\n\r\n`));
  });
}

describe('真 createCore、port:0 与 node:http 安全路由', () => {
  beforeEach(async () => {
    core = await createCore({ dataDir, env: {}, port: 0, output: (text) => output.push(text) }); ledger = new Ledger(dataDir);
  });
  it('真实 HTTP：所有路径和写接口均拒绝伪造 Host，有 cookie 也无例外', async () => {
    const { cookie } = await pair(); const port = present(core).port;
    const hosts = ['evil.com', `evil.com:${port}`, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'yuan.localhost', `yuan.localhost:${port === 65535 ? port - 1 : port + 1}`, `yuan.localhost.evil:${port}`, `evil.yuan.localhost:${port}`];
    for (const Host of hosts) for (const auth of [undefined, cookie]) for (const [path, method] of [
      ['/', 'GET'], ['/index.html', 'GET'], ['/api/tasks', 'GET'], ['/api/stream', 'GET'], ['/api/session', 'GET'], ['/api/pair', 'POST'], ['/api/messages', 'POST'],
    ]) {
      const response = await request(present(path), { method: present(method), cookie: auth, headers: { Host }, body: method === 'POST' ? {} : undefined });
      expect(response.status, `${Host} ${method} ${path}`).toBe(403); expect(response.headers.location).toBeUndefined();
    }
  });
  it('真实 HTTP：未配对、乱 cookie、吊销和过期的 GET/HEAD 均读不到账本', async () => {
    await unreadable(async (path, method, cookie) => { const result = await request(path, { method, cookie }); return { status: result.status, text: async () => result.text }; }, pair);
  });
  it('原始 socket：HTTP/1.0 缺 Host 拒绝，双 Host 不能获得账本数据', async () => {
    const { cookie } = await pair(); ticket('双Host秘密'); const good = `yuan.localhost:${present(core).port}`;
    const missing = await rawRequest([`Cookie: ${cookie}`], '1.0'); expect(missing.status).toBe(403); expect(missing.text).not.toContain('任务 双Host秘密');
    for (const hosts of [['evil.com', good], [good, 'evil.com']]) {
      const response = await rawRequest([...hosts.map((host) => `Host: ${host}`), `Cookie: ${cookie}`]);
      console.info(`双 Host ${hosts[0] === good ? '正确在前' : 'evil 在前'}: ${response.status}`);
      expect(Number.isInteger(response.status)).toBe(true);
      expect(response.status === 200 && response.text.includes('"tasks"')).toBe(false);
      expect(response.text).not.toContain('任务 双Host秘密');
    }
  });
  it('配对换 cookie、属性和哈希；同码不可重用；session 不泄漏哈希', async () => {
    expect((await request('/api/session')).status).toBe(401);
    expect((await request('/api/session', { cookie: `${COOKIE()}=invalid` })).status).toBe(401);
    const { cookie, id, response, code, token } = await pair(); const header = present(response.headers['set-cookie']?.[0]);
    expect(header).toContain('HttpOnly'); expect(header).toContain('SameSite=Strict'); expect(header).toContain('Path=/');
    expect(header).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`); expect(header).not.toMatch(/Domain=|Secure/i);
    expect(id).toMatch(/^bss-/); expect(existsSync(pairFile())).toBe(false);
    expect((await request('/api/pair', { method: 'POST', body: { code } })).status).toBe(401);
    expect((await request('/api/session', { cookie })).json()).toEqual({ paired: true, session_id: id });
    const rows = present(ledger).db.prepare('SELECT id,token_hash,created_at,expires_at,last_seen FROM board_sessions').all() as { id: string; token_hash: string; created_at: string; expires_at: string; last_seen: string }[];
    expect(rows).toEqual([expect.objectContaining({ id, last_seen: expect.any(String) })]); const row = present(rows[0]);
    expect(row.token_hash).toBe(sha(token)); expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(SESSION_TTL_MS);
  });
  it('规范化的配对码也能换会话', async () => {
    const { code } = newCode(); const response = await request('/api/pair', { method: 'POST', body: { code: ` \n${code.toLowerCase()}\t` } });
    expect(response.status).toBe(200); secrets.push(present(response.headers['set-cookie']?.[0]).split(';')[0]?.slice(`${COOKIE()}=`.length) ?? 'missing-token');
  });
  it('过期、缺码、五次错误统一 401；换新码后失败计数重置', async () => {
    const expired = newCode(Date.now() - PAIR_CODE_TTL_MS - 1);
    const old = await request('/api/pair', { method: 'POST', body: { code: expired.code } });
    expect(old.status).toBe(401); expect(old.json()).toEqual({ error: '配对码无效或已过期' }); expect(existsSync(pairFile())).toBe(false);
    const { code } = newCode();
    for (let i = 0; i < MAX_PAIR_FAILURES; i++) expect((await request('/api/pair', { method: 'POST', body: { code: 'wrong' } })).status).toBe(401);
    expect(existsSync(pairFile())).toBe(false); expect((await request('/api/pair', { method: 'POST', body: { code } })).status).toBe(401);
    newCode(); for (let i = 0; i < MAX_PAIR_FAILURES - 1; i++) await request('/api/pair', { method: 'POST', body: { code: 'wrong' } });
    const renewed = newCode(); expect((await request('/api/pair', { method: 'POST', body: { code: 'wrong' } })).status).toBe(401);
    const response = await request('/api/pair', { method: 'POST', body: { code: renewed.code } }); expect(response.status).toBe(200);
    secrets.push(present(response.headers['set-cookie']?.[0]).split(';')[0]?.slice(`${COOKIE()}=`.length) ?? 'missing-token');
  });
  it('pair 拒绝错/缺 Origin、127 Host 和错端口 Host，不消耗正确码', async () => {
    const { code } = newCode(); const port = present(core).port;
    for (const headers of [{ Origin: 'http://evil.example' }, { Origin: undefined }, { Host: `127.0.0.1:${port}` }, { Host: 'yuan.localhost:1' }, { Host: `localhost:${port}` }, { Origin: `http://localhost:${port}` }]) {
      expect((await request('/api/pair', { method: 'POST', headers, body: { code } })).status).toBe(403);
    }
    expect(existsSync(pairFile())).toBe(true);
    const response = await request('/api/pair', { method: 'POST', headers: { Host: `YUAN.LOCALHOST:${port}` }, body: { code } });
    expect(response.status).toBe(200); secrets.push(present(response.headers['set-cookie']?.[0]).split(';')[0]?.slice(`${COOKIE()}=`.length) ?? 'missing-token');
  });
  const unsafePair = async (kind: string) => {
    const { code } = newCode(); const target = join(dataDir, 'pair-target');
    if (kind === 'mode') chmodSync(pairFile(), 0o644);
    else { writeFileSync(target, readFileSync(pairFile()), { mode: 0o600 }); unlinkSync(pairFile()); symlinkSync(target, pairFile()); }
    expect((await request('/api/pair', { method: 'POST', body: { code } })).status).toBe(401); expect(existsSync(pairFile())).toBe(false);
    expect(present(ledger).db.prepare('SELECT * FROM board_sessions').all()).toEqual([]);
  };
  it('pair 的 symlink 文件失败关闭', () => unsafePair('symlink'));
  it.skipIf(platform.info.os === 'windows')('pair 的 mode 文件失败关闭', () => unsafePair('mode'));
  it('消费配对码失败返回 500，不发 cookie 或会话', async () => {
    const { code } = newCode();
    vi.spyOn(pairing, 'clearPairCode').mockImplementationOnce(() => { throw new Error('模拟删除失败'); });
    const response = await request('/api/pair', { method: 'POST', body: { code } });
    expect(response.status).toBe(500); expect(response.headers['set-cookie']).toBeUndefined();
    expect(present(ledger).db.prepare('SELECT * FROM board_sessions').all()).toEqual([]);
  });
  it('普通消息先防 CSRF 再查配对：错 Origin/端口/IP 403、text/plain 415；缺 Origin 未配对 401、已配对 202', async () => {
    const port = present(core).port;
    for (const Origin of ['http://evil.example', `http://yuan.localhost:${port === 1 ? 2 : 1}`, `http://127.0.0.1:${port}`]) {
      expect((await request('/api/messages', { method: 'POST', headers: { Origin }, body: { text: '安全消息' } })).status).toBe(403);
    }
    expect((await request('/api/messages', { method: 'POST', body: { text: '安全消息' } })).status).toBe(401);
    expect((await request('/api/messages', { method: 'POST', headers: { Origin: undefined }, body: { text: '安全消息' } })).status).toBe(401);
    expect((await request('/api/messages', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    const { cookie } = await pair();
    expect((await request('/api/messages', { method: 'POST', cookie, headers: { Origin: undefined }, body: { text: '安全消息' } })).status).toBe(202);
  });
  it('特权先防 CSRF 再查配对：缺 Origin 未配对 401、已配对 403；拒绝坏 cookie、text/plain、吊销与过期', async () => {
    const path = '/api/privileged/nonces'; const body = { card_kind: 'accepted', card_id: 't' };
    expect((await request(path, { method: 'POST', body })).status).toBe(401);
    expect((await request(path, { method: 'POST', body, cookie: `${COOKIE()}=invalid` })).status).toBe(401);
    expect((await request(path, { method: 'POST', headers: { Origin: 'http://evil.example' }, body })).status).toBe(403);
    expect((await request(path, { method: 'POST', headers: { Origin: undefined }, body })).status).toBe(401);
    expect((await request(path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    const first = await pair();
    expect((await request(path, { method: 'POST', cookie: first.cookie, headers: { Origin: undefined }, body })).status).toBe(403);
    expect((await request(path, { method: 'POST', cookie: first.cookie, headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    const second = await pair(); const revoke = (id: string) => request(`/api/privileged/sessions/${id}/revoke`, { method: 'POST', cookie: second.cookie, body: {} });
    expect((await revoke(first.id)).status).toBe(200); const revokedAt = () => present(ledger).db.prepare('SELECT revoked_at FROM board_sessions WHERE id=?').pluck().get(first.id); const at = revokedAt();
    expect((await revoke(first.id)).status).toBe(200); expect((await revoke('missing')).status).toBe(404);
    expect(at).toEqual(expect.any(String)); expect(revokedAt()).toBe(at); expect((await request(path, { method: 'POST', cookie: first.cookie, body })).status).toBe(401);
    expect((await request('/api/session', { cookie: first.cookie })).status).toBe(401);
    present(ledger).db.prepare('UPDATE board_sessions SET expires_at=? WHERE id=?').run(new Date(0).toISOString(), second.id);
    expect((await request(path, { method: 'POST', cookie: second.cookie, body })).status).toBe(401);
    expect((await request('/api/session', { cookie: second.cookie })).status).toBe(401);
  });
  it('JSON 解析失败 400，card_kind 错 400，非 ended 409，不存在 404', async () => {
    const { cookie } = await pair(); ticket('open', 'end', 'open');
    for (const path of ['/api/pair', '/api/privileged/nonces', '/api/privileged/tasks/open/accepted']) {
      expect((await request(path, { method: 'POST', cookie, body: '{' })).status).toBe(400);
    }
    expect((await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'approval', card_id: 'open' } })).status).toBe(400);
    for (const id of ['open', 'missing']) {
      const response = await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'accepted', card_id: id } });
      expect(response.status).toBe(id === 'open' ? 409 : 404); if (id === 'open') expect(response.json()).toEqual({ code: 'card_not_actionable' });
    }
  });
  it('nonce 拒绝乱写、跨会话、跨票、改标题与错误确认方式；失败不会消费', async () => {
    const first = await pair(); const second = await pair(); ticket('one'); ticket('two');
    const card = await nonce(first.cookie, 'one'); const t = currentTicket('one');
    expect(card.action_digest).toBe(sha(JSON.stringify(['accepted', t.id, t.title, t.goal, t.status, t.outcome, t.accepted_at, t.updated_at])));
    invalidNonce(await accept(first.cookie, 'one', 'random')); invalidNonce(await accept(second.cookie, 'one', card.nonce));
    invalidNonce(await accept(first.cookie, 'two', card.nonce));
    expect((await accept(first.cookie, 'one', card.nonce, 'wrong')).status).toBe(400);
    present(ledger).db.prepare('UPDATE tickets SET title=? WHERE id=?').run('已改变', 'one');
    invalidNonce(await accept(first.cookie, 'one', card.nonce));
    present(ledger).db.prepare('UPDATE tickets SET title=? WHERE id=?').run(t.title, 'one');
    expect((await accept(first.cookie, 'one', card.nonce)).status).toBe(200); invalidNonce(await accept(first.cookie, 'one', card.nonce));
  });
  it('nonce 已用、卡种篡改、任务状态改变均 409', async () => {
    const { cookie } = await pair(); ticket('one');
    const card = await nonce(cookie, 'one'); const db = present(ledger).db;
    db.prepare('UPDATE card_nonces SET used_at=? WHERE nonce_hash=?').run(new Date().toISOString(), sha(card.nonce));
    invalidNonce(await accept(cookie, 'one', card.nonce));
    db.prepare("UPDATE card_nonces SET used_at=NULL,card_kind='other' WHERE nonce_hash=?").run(sha(card.nonce));
    invalidNonce(await accept(cookie, 'one', card.nonce));
    db.prepare("UPDATE card_nonces SET card_kind='accepted' WHERE nonce_hash=?").run(sha(card.nonce));
    db.prepare("UPDATE tickets SET status='open' WHERE id='one'").run(); invalidNonce(await accept(cookie, 'one', card.nonce));
  });
  it.each(['done', 'end'] as const)('%s 可 accepted；保留事实，其他 nonce 失效，TaskView 带 accepted_at，明文不落盘', async (outcome) => {
    const { cookie, id } = await pair(); ticket('one', outcome); const before = currentTicket('one');
    const card = await nonce(cookie, 'one'); const spare = await nonce(cookie, 'one');
    const originalPublish = StreamHub.prototype.publish;
    const publish = vi.spyOn(StreamHub.prototype, 'publish').mockImplementation(function (this: StreamHub, event) {
      expect(present(ledger).db.inTransaction).toBe(false); expect(currentTicket('one').accepted_at).not.toBeNull();
      return originalPublish.call(this, event);
    });
    const response = await accept(cookie, 'one', card.nonce); expect(response.status).toBe(200);
    const result = response.json<{ accepted_at: string; outcome: string }>(); expect(result.outcome).toBe(outcome); expect(Number.isFinite(Date.parse(result.accepted_at))).toBe(true);
    expect(currentTicket('one')).toEqual({ ...before, accepted_at: result.accepted_at, accepted_session: id });
    const used = present(ledger).db.prepare('SELECT used_at,confirm_method FROM card_nonces WHERE nonce_hash=?').get(sha(card.nonce));
    expect(used).toEqual({ used_at: result.accepted_at, confirm_method: CONFIRM_METHOD });
    invalidNonce(await accept(cookie, 'one', card.nonce)); invalidNonce(await accept(cookie, 'one', spare.nonce));
    const next = await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'accepted', card_id: 'one' } });
    expect(next.status).toBe(409); expect(next.json()).toEqual({ code: 'card_not_actionable' });
    const tasks = (await request('/api/tasks', { cookie })).json<{ tasks: TaskView[] }>().tasks;
    expect(publish).toHaveBeenCalledExactlyOnceWith({ type: 'task.updated', data: { ...tasks[0], rev: expect.any(Number) } });
    expect(tasks).toEqual([expect.objectContaining({ id: 'one', accepted_at: result.accepted_at, outcome })]); scan();
  });
  it.each(['fail', 'unknown'])('停在核实 %s 的 blocked 单可在面板收下，完成卡和汇报一起收口', async verdict => {
    const { cookie, id } = await pair(); ticket('doubt', 'done', 'waiting_user');
    const db = present(ledger).db;
    db.prepare('UPDATE tickets SET outcome=NULL WHERE id=?').run('doubt');
    db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open','x')")
      .run('completion:asg-doubt', 'doubt', JSON.stringify({ type: 'completion_failed', assignment_id: 'asg-doubt', evidence: { verdict } }));
    const before = (await request('/api/tasks', { cookie })).json<{ tasks: TaskView[] }>().tasks[0];
    expect(before).toMatchObject({ waiting_on: 'blocked', status: 'completed' });
    const card = await nonce(cookie, 'doubt');
    const response = await accept(cookie, 'doubt', card.nonce);
    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({ outcome: 'done', accepted_at: expect.any(String) });
    expect(currentTicket('doubt')).toMatchObject({ status: 'ended', outcome: 'done', accepted_session: id, accepted_at: expect.any(String) });
    expect(db.prepare('SELECT status FROM inbox_items WHERE id=?').get('completion:asg-doubt')).toEqual({ status: 'resolved' });
    expect(db.prepare('SELECT category,reported_at FROM report_facts WHERE ticket_id=?').get('doubt')).toMatchObject({ category: 'done', reported_at: expect.any(Number) });
    invalidNonce(await accept(cookie, 'doubt', card.nonce));
  });
  it('正常结束的无核实卡 blocked 可从面板收下，完成证据不依赖最近五条事件', async () => {
    const { cookie, id } = await pair(); ticket('blocked', 'done', 'waiting_user');
    const db = present(ledger).db;
    db.prepare("UPDATE tickets SET outcome=NULL WHERE id='blocked'").run();
    db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('asg-blocked','stop',?,'x')").run(JSON.stringify({ status: 'completed', reason: 'end_turn' }));
    for (let i = 0; i < 6; i++) db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('asg-blocked','tool_call','{}','x')").run();
    db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('alert:blocked','alert','blocked','{}','open','x')").run();
    const before = (await request('/api/tasks', { cookie })).json<{ tasks: TaskView[] }>().tasks[0];
    expect(before).toMatchObject({ waiting_on: 'blocked', can_accept: true });
    expect(before?.events.some(e => e.kind === 'stop')).toBe(false);
    const card = await nonce(cookie, 'blocked');
    expect((await accept(cookie, 'blocked', card.nonce)).status).toBe(200);
    expect(currentTicket('blocked')).toMatchObject({ status: 'ended', outcome: 'done', accepted_session: id, accepted_at: expect.any(String) });
    expect(db.prepare("SELECT status FROM inbox_items WHERE id='alert:blocked'").get()).toEqual({ status: 'resolved' });
    expect(db.prepare("SELECT category,reported_at FROM report_facts WHERE ticket_id='blocked'").get()).toMatchObject({ category: 'done', reported_at: expect.any(Number) });
  });
  it.each(['approval', 'quota', 'question', 'assignment'])('无卡 blocked 领 nonce 后新增 %s，提交须拒绝且不消费 nonce', async kind => {
    const { cookie } = await pair(); ticket('blocked', 'done', 'waiting_user'); const db = present(ledger).db;
    db.prepare("UPDATE tickets SET outcome=NULL WHERE id='blocked'").run();
    const stop = () => db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'stop',?,'x')");
    stop().run('asg-blocked', JSON.stringify({ status: 'completed', reason: 'end_turn' }));
    const card = await nonce(cookie, 'blocked');
    if (kind === 'approval') db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('p','blocked','push','{}','pending')").run();
    if (kind === 'quota') db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('asg-blocked','worker_quota',?,'x')").run(JSON.stringify({ message: '额度用完', raw: '', reset_text: null }));
    if (kind === 'question') db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES('d','q','blocked','asg-blocked','问题','pending','x')").run();
    if (kind === 'assignment') {
      db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('asg-new','blocked','ses-blocked','fake','mac','completed')").run();
      stop().run('asg-new', JSON.stringify({ status: 'completed', reason: 'end_turn' }));
    }
    const rejected = await accept(cookie, 'blocked', card.nonce);
    expect(rejected.status).toBe(409);
    expect(rejected.json<{ code: string }>().code).toBe('nonce_invalid');
    if (kind !== 'assignment') expect(rejected.json<{ error: string }>().error).toContain({ approval: '审批', quota: '额度', question: '提问' }[kind]);
    expect(currentTicket('blocked').accepted_at).toBeNull();
    expect(db.prepare('SELECT used_at FROM card_nonces WHERE nonce_hash=?').get(sha(card.nonce))).toEqual({ used_at: null });
    if (kind !== 'assignment') {
      const denied = await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'accepted', card_id: 'blocked' } });
      expect(denied.status).toBe(409);
      expect(denied.json<{ error: string }>().error).toContain({ approval: '审批', quota: '额度', question: '提问' }[kind]);
      const view = (await request('/api/tasks', { cookie })).json<{ tasks: TaskView[] }>().tasks[0];
      expect(view?.can_accept).toBe(false);
    }
  });
  it('核实卡变化或已处理时，旧收下 nonce 不可用；普通 waiting_user 不可冒充验收', async () => {
    const { cookie } = await pair(); ticket('doubt', 'done', 'waiting_user'); ticket('quota', 'done', 'waiting_user');
    const db = present(ledger).db;
    db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open','x')")
      .run('completion:asg-doubt', 'doubt', JSON.stringify({ type: 'completion_failed', assignment_id: 'asg-doubt', evidence: { verdict: 'unknown' } }));
    const card = await nonce(cookie, 'doubt');
    const body = db.prepare('SELECT body FROM inbox_items WHERE id=?').get('completion:asg-doubt') as { body: string };
    db.prepare('UPDATE inbox_items SET body=? WHERE id=?').run(JSON.stringify({ type: 'completion_failed', assignment_id: 'asg-doubt', evidence: { verdict: 'fail' } }), 'completion:asg-doubt');
    invalidNonce(await accept(cookie, 'doubt', card.nonce));
    db.prepare('UPDATE inbox_items SET body=? WHERE id=?').run(body.body, 'completion:asg-doubt');
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run('completion:asg-doubt');
    invalidNonce(await accept(cookie, 'doubt', card.nonce));
    expect((await request('/api/privileged/nonces', { method: 'POST', cookie, body: { card_kind: 'accepted', card_id: 'quota' } })).status).toBe(409);
    expect(currentTicket('doubt').accepted_at).toBeNull();
  });
  it('事务两条 UPDATE changes 必须为一，否则回滚 nonce 与 accepted', async () => {
    const { cookie } = await pair(); ticket('one'); const card = await nonce(cookie, 'one'); const db = present(ledger).db;
    db.exec('CREATE TRIGGER refuse_nonce BEFORE UPDATE OF used_at ON card_nonces BEGIN SELECT RAISE(IGNORE); END');
    invalidNonce(await accept(cookie, 'one', card.nonce)); expect(currentTicket('one').accepted_at).toBeNull();
    db.exec('DROP TRIGGER refuse_nonce');
    db.exec("CREATE TRIGGER refuse_accept BEFORE UPDATE OF accepted_at ON tickets BEGIN SELECT RAISE(IGNORE); END");
    invalidNonce(await accept(cookie, 'one', card.nonce)); expect(currentTicket('one').accepted_at).toBeNull();
    expect(db.prepare('SELECT used_at FROM card_nonces WHERE nonce_hash=?').get(sha(card.nonce))).toEqual({ used_at: null });
    db.exec('DROP TRIGGER refuse_accept'); expect((await accept(cookie, 'one', card.nonce)).status).toBe(200);
  });
  it('页面和 API 的回环 IP Host 均拒绝且不跳转', async () => {
    const port = present(core).port; const headers = { Host: `127.0.0.1:${port}` };
    const response = await request('/x?y=1', { headers }); expect(response.status).toBe(403);
    expect(response.headers.location).toBeUndefined();
    const api = await request('/api/unknown', { headers }); expect(api.status).toBe(403); expect(api.headers.location).toBeUndefined();
  });
});

it('重启 core 清除旧配对码，POST /api/pair 401 且文件不存在', async () => {
  const { code } = newCode(); core = await createCore({ dataDir, env: {}, port: 0, output: (text) => output.push(text) });
  expect(existsSync(pairFile())).toBe(false);
  expect((await request('/api/pair', { method: 'POST', body: { code } })).status).toBe(401);
});
it('已有 core 正在运行时重复启动不清码，运行中创建的码仍可用', async () => {
  core = await createCore({ dataDir, env: {}, port: 0, output: (text) => output.push(text) }); const { code } = newCode();
  await expect(createCore({ dataDir, env: {}, port: 0, output: () => {} })).rejects.toThrow('已有 core 正在运行');
  expect(existsSync(pairFile())).toBe(true);
  const response = await request('/api/pair', { method: 'POST', body: { code } }); expect(response.status).toBe(200);
  secrets.push(present(response.headers['set-cookie']?.[0]).split(';')[0]?.slice(`${COOKIE()}=`.length) ?? 'missing-token');
});

describe('进程内看板安全', () => {
  let app: ReturnType<typeof createHttpApp>; let router: Yuan; let hub: StreamHub;
  const port = 7788;
  const api = (path: string, options: { method?: string; cookie?: string; body?: unknown; headers?: Record<string,string | undefined> } = {}) => {
    const method = options.method ?? 'GET';
    const raw = { Host: `yuan.localhost:${port}`, ...(method !== 'GET' && { Origin: `http://yuan.localhost:${port}`, 'Content-Type': 'application/json' }), ...(options.cookie && { Cookie: options.cookie }), ...options.headers };
    return app.request(`http://yuan.localhost:${port}${path}`, { method, headers: Object.fromEntries(Object.entries(raw).filter((entry): entry is [string,string] => entry[1] !== undefined)), ...(options.body !== undefined && { body: JSON.stringify(options.body) }) });
  };
  const paired = async () => {
    const { code } = newCode(); const response = await api('/api/pair', { method: 'POST', body: { code } }); expect(response.status).toBe(200);
    const cookie = present(response.headers.get('set-cookie')).split(';')[0] ?? ''; secrets.push(cookie.slice(`${COOKIE()}=`.length));
    const { session_id: id } = await response.json() as { session_id: string }; return { id, cookie, response };
  };
  const revoked = (id: string) => present(ledger).db.prepare('SELECT revoked_at FROM board_sessions WHERE id=?').get(id) as { revoked_at: string | null };
  const audits = () => present(ledger).db.prepare('SELECT * FROM board_audit').all();
  beforeEach(() => {
    const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null; ledger = new Ledger(dataDir);
    const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' }); router = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
    hub = new StreamHub(); app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub, port: () => port });
  });
  afterEach(async () => { hub.close(); await router.close(); });
  it('GET/HEAD 配对守卫覆盖未知 API 和 /api，编码路径同样拒绝', async () => {
    await unreadable(async (path, method, cookie) => api(path, { method, cookie }), paired);
    console.info('/%61pi/tasks：GET/HEAD 401，Hono 路由匹配配对守卫，无账本数据');
  });
  it('枚举全部注册路由：未配对时白名单外一律 401，业务处理函数不执行', async () => {
    // 从 Hono 的注册表取路由，新加路由自动进枚举；'ALL' 是中间件，具体方法才是业务路由。
    const routes = app.routes.filter((r) => r.method !== 'ALL');
    const apiRoutes = routes.filter((r) => r.path.startsWith('/api'));
    // 枚举为空或少了已知路由都算失败，不能让这条测试空转通过。
    for (const known of ['POST /api/pair', 'GET /api/pair', 'POST /api/messages', 'GET /api/messages', 'GET /api/tasks', 'GET /api/worker-events', 'GET /api/meta', 'GET /api/stream', 'GET /api/session', 'POST /api/privileged/sessions/:id/revoke', 'POST /api/privileged/nonces', 'POST /api/privileged/tasks/:id/accepted']) {
      expect(apiRoutes.map((r) => `${r.method} ${r.path}`), known).toContain(known);
    }
    // /api 之外只允许静态页壳，它在 /api 上回 404，不碰账本。
    expect(routes.filter((r) => !r.path.startsWith('/api')).map((r) => `${r.method} ${r.path}`)).toEqual(['GET /*']);
    const paths = [...new Set(apiRoutes.map((r) => r.path.replace(/:[^/]+/g, 'x')))];
    let checked = 0;
    for (const path of paths) for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      if ((method === 'POST' || method === 'GET') && path === '/api/pair') continue;
      const response = await api(path, { method, ...(['GET', 'HEAD', 'OPTIONS'].includes(method) ? {} : { body: { text: '未配对写入', code: 'x', nonce: 'x' } }) });
      expect(response.status, `${method} ${path}`).toBe(401); checked++;
      await response.body?.cancel();
    }
    expect(checked).toBe(paths.length * 7 - 2);
    expect(readArchive(dataDir, 'mac').filter((e) => e.type === 'user_message')).toEqual([]);
    expect(present(ledger).db.prepare('SELECT count(*) AS n FROM card_nonces').get()).toEqual({ n: 0 });
  });
  it('未配对写接口：缺 Origin、坏 cookie、吊销、过期都 401，白名单只认精确的 GET、POST /api/pair', async () => {
    const write = { method: 'POST', body: { text: '未配对写入' } };
    expect((await api('/api/messages', { ...write, headers: { Origin: undefined } })).status).toBe(401);
    expect((await api('/api/messages', { ...write, cookie: `${COOKIE()}=forged` })).status).toBe(401);
    const a = await paired(); expect((await api('/api/messages', { method: 'POST', body: { text: '已配对写入' }, cookie: a.cookie })).status).toBe(202);
    present(ledger).db.prepare('UPDATE board_sessions SET revoked_at=? WHERE id=?').run(new Date().toISOString(), a.id);
    expect((await api('/api/messages', { ...write, cookie: a.cookie })).status).toBe(401);
    const b = await paired();
    present(ledger).db.prepare('UPDATE board_sessions SET expires_at=? WHERE id=?').run(new Date(0).toISOString(), b.id);
    expect((await api('/api/messages', { ...write, cookie: b.cookie })).status).toBe(401);
    // 未注册路径、尾斜杠、双斜杠、编码路径都不能借白名单或路由缺口绕开。
    for (const [path, method] of [['/api/unknown', 'POST'], ['/api/unknown', 'DELETE'], ['/api', 'POST'], ['/api/', 'POST'], ['/api/pair/', 'POST'], ['/api/pair/x', 'POST'], ['/api/pair/', 'GET'], ['/api/pair', 'HEAD'], ['/api/pair', 'OPTIONS'], ['/api/pair', 'DELETE'], ['/api//messages', 'POST'], ['/%61pi/messages', 'POST'], ['/api/%6Dessages', 'POST']] as const) {
      const response = await api(path, { method, ...(method === 'POST' || method === 'DELETE' ? { body: { text: '未配对写入' } } : {}) });
      expect(response.status, `${method} ${path}`).toBe(401);
    }
    // //api/messages 不落进 /api/*，这里只要求写不进去、也没有账本内容。
    const slash = await api('//api/messages', write); expect(slash.status).toBe(404);
    expect(readArchive(dataDir, 'mac').filter((e) => e.type === 'user_message').map((e) => e.text)).toEqual(['已配对写入']);
  });
  it('没会话时 GET /api/pair 只给打开看板的命令，别的接口照旧 401', async () => {
    const response = await api('/api/pair'); expect(response.status).toBe(200);
    const { open } = await response.json() as { open: string };
    expect(open).toBe(yuanCommand(dataDir, 'open')); expect(open).toMatch(/^node \S+[\\/]apps[\\/]core[\\/]bin[\\/]yuan\.mjs --data-dir \S+ open$/);
    expect((await api('/api/session')).status).toBe(401); expect((await api('/api/messages')).status).toBe(401);
  });
  it('cookie 名带端口：同一台机器上两个 core 的会话不串', async () => {
    const { response } = await paired(); expect(response.headers.get('set-cookie')).toMatch(/^yuan_session_7788=/);
  });
  it('白名单生效：POST /api/pair 无需会话，错码返回配对错误；静态页壳无需会话', async () => {
    const wrong = await api('/api/pair', { method: 'POST', body: { code: 'WRONG-WRONG' } });
    // 错码也回 401，要靠响应体区分：这是配对入口的回答，不是默认拒。
    expect(wrong.status).toBe(401); expect((await wrong.json() as { error: string }).error).not.toBe('需要看板配对');
    await paired();
    expect((await api('/')).status).not.toBe(401);
  });
  it.each(['revoked_at', 'expires_at'] as const)('SSE %s 后事件不再写出，队列中的事件也丢弃且流结束', async (field) => {
    const { cookie, id } = await paired(); const response = await api('/api/stream', { cookie }); expect(response.status).toBe(200);
    const reader = present(response.body).getReader(); const decoder = new TextDecoder();
    try {
      expect(decoder.decode((await reader.read()).value)).toBe(': connected\n\n');
      const before = present(ledger).db.prepare('SELECT total_changes() AS n').get();
      hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 0, text: '有效会话事件' } });
      expect(decoder.decode((await reader.read()).value)).toContain('有效会话事件');
      expect(present(ledger).db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
      // 发布先排队，同步吊销/过期必须在真正写入前挡住。
      hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 1, text: '队列内秘密' } });
      present(ledger).db.prepare(`UPDATE board_sessions SET ${field}=? WHERE id=?`).run(new Date(Date.now() - 1000).toISOString(), id);
      hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 2, text: '失效后秘密' } });
      const chunks: string[] = [];
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; chunks.push(decoder.decode(chunk.value)); }
      expect(chunks.join('')).toBe(''); await waitFor(() => hub.disconnects.size === 0);
    } finally { await reader.cancel(); }
  });
  it.each(['revoked_at', 'expires_at'] as const)('空闲 SSE %s 后最迟下一次 15 秒心跳结束且不写心跳', async (field) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); const { cookie, id } = await paired();
    const reader = present((await api('/api/stream', { cookie })).body).getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n');
      present(ledger).db.prepare(`UPDATE board_sessions SET ${field}=? WHERE id=?`).run(new Date(Date.now() - 1000).toISOString(), id);
      await vi.advanceTimersByTimeAsync(15000); expect(await reader.read()).toEqual({ value: undefined, done: true });
      expect(hub.disconnects.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    } finally { await reader.cancel(); vi.useRealTimers(); }
  });
  it('strict 拒绝 localhost Host/Origin；大写 yuan Host 可用，cookie 无 Domain', async () => {
    const { code } = newCode();
    for (const headers of [{ Host: `localhost:${port}` }, { Origin: `http://localhost:${port}` }, { Origin: undefined }]) expect((await api('/api/pair', { method: 'POST', body: { code }, headers })).status).toBe(403);
    expect((await api('/api/session', { headers: { Host: `localhost:${port}` } })).status).toBe(403);
    const session = await paired(); expect(session.response.headers.get('set-cookie')).not.toMatch(/Domain=/i);
    expect((await api('/api/session', { cookie: session.cookie, headers: { Host: `YUAN.LOCALHOST:${port}` } })).status).toBe(200);
  });
  it('全局严格 Host 拒绝伪后缀和回环别名，页面与 API 均无跳转', async () => {
    for (const Host of ['localhost.evil','yuan.localhost.evil','evil.yuan.localhost','foo.localhost']) expect((await api('/api/meta', { headers: { Host } })).status).toBe(403);
    for (const Host of [`localhost:${port}`,`127.0.0.1:${port}`,`[::1]:${port}`]) {
      const response = await api('/deep/path?x=1&y=2', { headers: { Host } }); expect(response.status).toBe(403); expect(response.headers.get('location')).toBeNull();
      const missing = await api('/api/missing', { headers: { Host } }); expect(missing.status).toBe(403); expect(missing.headers.get('location')).toBeNull();
    }
    expect((await api('/api/messages', { method: 'POST', body: { text: '安全消息' }, headers: { Origin: `http://localhost:${port}` } })).status).toBe(403);
  });
  it('吊销同事务写一行审计；重复吊销不改时间、不增行；不存在 404 无新增行', async () => {
    const target = await paired(); const actor = await paired();
    const revoke = (id: string) => api(`/api/privileged/sessions/${id}/revoke`, { method: 'POST', cookie: actor.cookie, body: {} });
    expect((await revoke('missing')).status).toBe(404); expect(audits()).toEqual([]);
    expect((await revoke(target.id)).status).toBe(200); const at = revoked(target.id).revoked_at; expect(at).not.toBeNull();
    expect(audits()).toEqual([{ id: 1, at, action: 'session.revoke', actor_session: actor.id, target_id: target.id }]);
    expect((await revoke(target.id)).status).toBe(200); expect(revoked(target.id).revoked_at).toBe(at); expect(audits()).toHaveLength(1);
    expect((await revoke('missing')).status).toBe(404); expect(audits()).toHaveLength(1);
  });
  it('吊销拒绝缺失/外来/localhost Origin 与无 cookie，不改目标、不写审计', async () => {
    const target = await paired(); const actor = await paired(); const path = `/api/privileged/sessions/${target.id}/revoke`;
    for (const Origin of [undefined,'http://evil.example',`http://localhost:${port}`]) {
      expect((await api(path, { method: 'POST', cookie: actor.cookie, body: {}, headers: { Origin } })).status).toBe(403);
      expect(revoked(target.id).revoked_at).toBeNull(); expect(audits()).toEqual([]);
    }
    expect((await api(path, { method: 'POST', body: {} })).status).toBe(401); expect(revoked(target.id).revoked_at).toBeNull(); expect(audits()).toEqual([]);
  });
  it('审计 INSERT 失败响应 500，同事务回滚吊销', async () => {
    const target = await paired(); const actor = await paired();
    present(ledger).db.exec("CREATE TEMP TRIGGER refuse_audit BEFORE INSERT ON board_audit BEGIN SELECT RAISE(ABORT,'x'); END");
    const response = await api(`/api/privileged/sessions/${target.id}/revoke`, { method: 'POST', cookie: actor.cookie, body: {} });
    expect(response.status).toBe(500); expect(revoked(target.id).revoked_at).toBeNull(); expect(audits()).toEqual([]);
  });
});
