import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Conversations, type ConversationsDeps } from '../../src/conversations/service.ts';
import { insertConv } from '../../src/conversations/store.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { readArchive } from '../../src/memory/archive.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { testConfig } from '../helpers.ts';

const opened: Ledger[] = [];
afterAll(() => opened.forEach((l) => l.close()));
function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-arch-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir); opened.push(ledger);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'Asia/Shanghai' });
  let ms = Date.parse('2026-01-01T00:00:00Z');
  const gates: (() => void)[] = [];
  const hold = { model: false, reap: false };
  const wait = (on: boolean) => on ? new Promise<void>((r) => gates.push(r)) : Promise.resolve();
  const convs = new Conversations({ ledger, dataDir, config, writer, emit: () => {}, now: () => new Date(ms += 1000),
    yuan: { stop: async () => 'idle', summaryOf: () => null, conclusionModel: async () => { await wait(hold.model); return '结论'; } },
    direct: { reap: () => wait(hold.reap) }, bots: {},
  } as unknown as ConversationsDeps);
  // list() 要整套大脑链，这里只要库里的行。
  convs.list = () => ({ conversations: [] }) as unknown as ReturnType<Conversations['list']>;
  const parent = () => insertConv(ledger.db, { kind: 'agent', parent: null, agent: 'kimi', cwd: dataDir, at: new Date(ms).toISOString() }).id;
  const release = () => gates.splice(0).forEach((r) => r());
  const orphans = () => ledger.db.prepare("SELECT c.id FROM conversations c JOIN conversations p ON p.id=c.parent_id WHERE c.archived_at IS NULL AND p.archived_at IS NOT NULL").all();
  return { dataDir, config, ledger, writer, convs, parent, hold, release, orphans };
}

it('任意先后的开收和放回之后没有活着的旁聊挂在收起的对话下', async () => {
  const r = rig();
  const { db } = r.ledger;
  const p = r.parent();
  const sides = () => db.prepare("SELECT id FROM conversations WHERE kind='side' ORDER BY rowid").pluck().all() as string[];
  const key = () => {
    const rows = db.prepare('SELECT kind,archived_at a FROM conversations ORDER BY rowid').all() as { kind: string; a: string | null }[];
    const stamps = [...new Set(rows.flatMap((x) => x.a ?? []))].sort();
    return rows.map((x) => `${x.kind}${x.a === null ? '-' : stamps.indexOf(x.a)}`).join();
  };
  const ops: (() => unknown)[] = [
    () => { if (sides().length < 2 && !db.prepare('SELECT archived_at FROM conversations WHERE id=?').pluck().get(p)) r.convs.openSide(p, 't', 'a'); },
    () => r.convs.archive(p), () => r.convs.restore('agent', p),
    ...[0, 1].flatMap((i) => [() => sides()[i] && r.convs.archive(sides()[i] as string), () => sides()[i] && r.convs.restore('side', sides()[i] as string)]),
  ];
  const best = new Map<string, number>();
  let archivedParent = 0;
  const visit = async (left: number) => {
    const k = key();
    if ((best.get(k) ?? -1) >= left) return;
    best.set(k, left);
    expect(r.orphans(), k).toEqual([]);
    if (k.startsWith('agent') && !k.startsWith('agent-')) archivedParent++;
    if (!left) return;
    for (const op of ops) {
      db.exec('SAVEPOINT s');
      await op();
      await visit(left - 1);
      db.exec('ROLLBACK TO s'); db.exec('RELEASE s');
    }
  };
  await visit(7);
  expect(archivedParent).toBeGreaterThan(3);
  expect(best.size).toBeGreaterThan(15);
  process.stdout.write(`archive states ${best.size}\n`);
});

it.fails('正在收起直连对话时开的旁聊不会活在收起的对话下', async () => {
  const r = rig();
  const p = r.parent();
  r.hold.reap = true;
  const closing = r.convs.archive(p);
  r.convs.open({ kind: 'side', parent: p });
  r.release(); await closing;
  expect(r.orphans()).toEqual([]);
});

it.fails('一条旁聊同时收两次只往父对话落一句结论', async () => {
  const r = rig();
  const side = r.convs.openSide('main', '题', '事');
  const user = r.writer.user('聊一句', `thr-${side}`, 'web', side);
  r.ledger.recordUser(user);
  r.hold.model = true;
  const both = Promise.all([r.convs.archive(side), r.convs.archive(side)]);
  await new Promise((done) => setImmediate(done));
  r.release(); await both;
  expect(readArchive(r.dataDir, r.config.agent.device_id).filter((e) => e.type === 'assistant_message' && e.side?.conv === side)).toHaveLength(1);
});
