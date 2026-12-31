import * as fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { newId } from '../src/ledger/ids.ts';
import { cleanupOrphanTmp } from '../src/workers/tmp-cleanup.ts';
import { createCore } from '../src/start.ts';
import { saveConfig, testConfig } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }));
vi.mock('@hono/node-server', () => ({ serve: (_options: unknown, listening: (info: { port: number }) => void) => {
  const server = Object.assign(new EventEmitter(), { close: (done: () => void) => done() });
  queueMicrotask(() => listening({ port: 8765 })); return server;
} }));
let dir: string; let root: string; let ledger: Ledger; let tickets: Tickets;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'yuan-tmp-cleanup-test-')); root = join(dir, 'tmp'); fs.mkdirSync(root);
  testConfig(dir, 'http://fake.invalid'); ledger = new Ledger(dir); tickets = new Tickets(ledger);
});
afterEach(() => { vi.restoreAllMocks(); ledger.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const pathFor = (id: string) => join(root, `yuan-${id.slice(-8).toLowerCase()}`);
function ticket(status: 'ended' | 'running' | 'waiting_user') {
  const t = tickets.dispatch(newId('op'), { title: 'test', goal: 'test', repo: dir, worker: 'fake', threadId: 'main', nodeId: 'mac', completion: [] });
  ledger.db.prepare('UPDATE tickets SET status=?,outcome=? WHERE id=?').run(status, status === 'ended' ? 'done' : null, t.id);
  ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(t.id);
  ledger.db.prepare("UPDATE effects SET status='done'").run();
  fs.mkdirSync(pathFor(t.id)); return t.id;
}
it('only ended tickets are removed; running/waiting, tickets unknown to this ledger (another core), unparseable names and symlinks stay', () => {
  const ended = ticket('ended'); const running = ticket('running'); const waiting = ticket('waiting_user');
  const missing = newId('tkt'); fs.mkdirSync(pathFor(missing));
  const invalid = join(root, 'yuan-not-a-ticket'); fs.mkdirSync(invalid);
  const target = join(dir, 'target'); fs.mkdirSync(target); fs.writeFileSync(join(target, 'keep'), 'keep');
  const link = pathFor(newId('tkt')); fs.symlinkSync(target, link);
  // 不递归扫其他目录中的匹配名字。
  const nested = join(root, 'container'); fs.mkdirSync(nested); fs.mkdirSync(join(nested, 'yuan-00000000'));
  const result = cleanupOrphanTmp(ledger, root);
  expect(fs.existsSync(pathFor(ended))).toBe(false);
  for (const p of [pathFor(missing), pathFor(running), pathFor(waiting), invalid, link, target, join(nested, 'yuan-00000000')]) expect(fs.existsSync(p)).toBe(true);
  expect(result.removed).toBe(1); expect(result.skipped).toBe(5);
  expect(result.details).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'ticket_active' }), expect.objectContaining({ reason: 'ticket_unknown' }), expect.objectContaining({ reason: 'unparseable' }), expect.objectContaining({ reason: 'symlink' })]));
});
it.skipIf(platform.info.os === 'windows')('files and directories owned by another uid are skipped', () => {
  const file = pathFor(newId('tkt')); fs.writeFileSync(file, 'keep');
  const foreign = pathFor(newId('tkt')); fs.mkdirSync(foreign);
  const lstat = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
    const stat = lstat(path); if (String(path) === foreign) stat.uid += 1; return stat;
  }) as typeof fs.lstatSync);
  const result = cleanupOrphanTmp(ledger, root);
  expect(result).toMatchObject({ removed: 0, skipped: 2 });
  expect(result.details.map(d => d.reason).sort()).toEqual(['not_directory', 'owner_mismatch']);
});
it('eight-character suffix collisions preserve the directory when any matching ticket is active', () => {
  const ended = ticket('ended'); const other = ticket('waiting_user');
  ledger.db.prepare('INSERT INTO tickets(id,title,goal,status,mandate,origin_thread_id,created_at,updated_at) SELECT ?,title,goal,status,mandate,origin_thread_id,created_at,updated_at FROM tickets WHERE id=?').run(`tkt-${'0'.repeat(18)}${ended.slice(-8)}`, other);
  expect(cleanupOrphanTmp(ledger, root).removed).toBe(0);
  expect(fs.existsSync(pathFor(ended))).toBe(true);
});
it('core startup scans the injected root and persists counts/reasons without opening a real listener', async () => {
  const ended = ticket('ended'); const invalid = join(root, 'yuan-invalid'); fs.mkdirSync(invalid);
  const config = testConfig(dir, 'http://fake.invalid'); config.models.router = null; saveConfig(dir, config);
  const core = await createCore({ dataDir: dir, env: { HOME: dir }, orphanTmpRoot: root, output: () => {}, workerAdapter: { start: async () => { throw new Error('must not start worker'); } } });
  await core.close();
  expect(fs.existsSync(pathFor(ended))).toBe(false); expect(fs.existsSync(invalid)).toBe(true);
  const logs = fs.readdirSync(join(dir, 'logs')).map(name => fs.readFileSync(join(dir, 'logs', name), 'utf8')).join('');
  expect(logs).toContain('tmp_cleanup'); expect(logs).toContain('"removed":1'); expect(logs).toContain('unparseable');
});
