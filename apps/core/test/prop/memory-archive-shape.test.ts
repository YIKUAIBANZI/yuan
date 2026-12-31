import { mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { clearArchiveIndex, searchArchive, syncArchiveIndex } from '../../src/memory/search-index.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { platform } from '../../src/platform/index.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { forAll, type Draw } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-archive-'));
const ledger = new Ledger(dir);
afterAll(() => ledger.close());
const archive = join(dir, 'archive');
const jsonl = () => existsSync(archive) ? readdirSync(archive, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => join(archive, f)).sort() : [];
/** 神谕：自己把盘上每行解一遍。 */
const onDisk = () => jsonl().flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { device_seq: number })).sort((a, b) => a.device_seq - b.device_seq);
const indexed = () => ledger.db.prepare('SELECT file,event_id,text FROM archive_index ORDER BY file,event_id').all();
let moved = 0;
const fresh = () => {
  if (existsSync(archive)) platform.files.rename(archive, join(dir, `old-${moved++}`));
  clearArchiveIndex(ledger.db);
  let day = 1;
  const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai', now: () => new Date(Date.UTC(2026, 10, day, 4)) });
  return { writer, nextDay: () => { day++; } };
};

const STEPS = ['append', 'append', 'append', 'day', 'drop-line', 'edit-line', 'edit-in-place', 'drop-file'] as const;

test('追加、换天、整文件改写、删文件之后，缓存读出和索引都等于从盘上重来', async () => {
  const hit = { 'drop-line': 0, 'edit-line': 0, 'edit-in-place': 0, 'drop-file': 0 };
  await forAll((d) => d.list((x) => ({ step: x.pick(STEPS), at: x.int(0, 9), look: x.bool() }), 1, 14), (steps) => {
    const w = fresh();
    let n = 0;
    for (const { step, at, look } of steps) {
      const files = jsonl();
      const file = files[at % Math.max(1, files.length)];
      if (step === 'append') w.writer.user(`话 ${n++}`);
      else if (step === 'day') w.nextDay();
      else if (file) {
        hit[step]++;
        if (step === 'drop-file') unlinkSync(file);
        else {
          const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
          const i = at % Math.max(1, lines.length);
          // 照忘掉流程那样写旁边再改名；编辑器里手改是就地写。改一行时长度不变。
          const next = step === 'drop-line' ? lines.toSpliced(i, 1) : lines.map((l, k) => k === i ? l.replace('话', '画') : l);
          const out = step === 'edit-in-place' ? file : `${file}.tmp`;
          writeFileSync(out, next.map((l) => `${l}\n`).join(''));
          if (out !== file) platform.files.rename(out, file);
        }
      }
      // 只有时读时不读，缓存和索引才会落后几步。
      if (look) { readArchiveLines(dir); readArchiveLines(dir, 'mac'); syncArchiveIndex(ledger); }
    }
    expect(readArchiveLines(dir)).toEqual(onDisk());
    expect(readArchiveLines(dir, 'mac')).toEqual(onDisk());
    syncArchiveIndex(ledger);
    const incremental = indexed();
    clearArchiveIndex(ledger.db);
    syncArchiveIndex(ledger);
    expect(incremental).toEqual(indexed());
  }, { runs: 40 });
  expect(Math.min(...Object.values(hit))).toBeGreaterThan(8);
});

const PIECES = ['甲', 'a', ' ', '\n', '\r', '\u2028', '\ud800', '"', '\\', '{', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '😀', ''];
const words = (d: Draw) => d.text(PIECES, 6);
const maybe = <T>(d: Draw, v: () => T) => d.bool() ? v() : undefined;
const METHODS = ['user', 'assistant', 'tool', 'task', 'change'] as const;

test('写入者每个公开写法写出的行，读取端都原样读得回', async () => {
  const hit = Object.fromEntries(METHODS.map((m) => [m, 0])) as Record<typeof METHODS[number], number>;
  await forAll((d) => {
    const method = d.pick(METHODS);
    const text = words(d);
    const id = () => words(d) || 'x';
    const opt = { thread: maybe(d, id), channel: maybe(d, () => words(d)), conv: maybe(d, id), about: maybe(d, () => ({ quote: words(d) })), proactive: maybe(d, () => d.bool()), splits: maybe(d, () => d.list((x) => ({ at: x.int(0, 8), before: words(x) }), 0, 3)), ids: d.list(id, 1, 3), id: id() };
    return { method, text, opt };
  }, ({ method, text, opt }) => {
    const { writer } = fresh();
    writer.user('前一句');
    const out = method === 'user' ? writer.user(text, opt.thread, opt.channel, opt.conv, opt.id, opt.about as never)
      : method === 'assistant' ? writer.assistant(text, opt.id, opt.ids, opt.thread, opt.channel, opt.proactive, undefined, undefined, { conv: opt.conv, splits: opt.splits } as never)
        : method === 'tool' ? writer.toolSummary(text, opt.id, opt.id, opt.conv)
          : method === 'task' ? writer.taskEvent(text, 'evt-task', opt.id, opt.conv, opt.thread)
            : writer.memoryChange({ actor: 'yuan', text, file: 'profile.md', item_ids: opt.ids, commit: opt.id, src_event_ids: opt.ids });
    hit[method]++;
    expect(readArchiveLines(dir).at(-1)).toEqual(JSON.parse(JSON.stringify(out)));
    expect(readArchiveLines(dir)).toHaveLength(2);
    expect(out).toHaveProperty('event_id');
  }, { runs: 80 });
  expect(Math.min(...Object.values(hit))).toBeGreaterThan(8);
});

test('忘掉之后写下的墓碑行也读得回', async () => {
  const f = forgetFixture();
  const { proposal } = await f.propose();
  const { tombstone_id } = f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(readArchiveLines(f.dataDir).filter((e) => e.type === 'tombstone' && e.tombstone_id === tombstone_id)).toHaveLength(1);
});

test('流水里某一行被就地手改过，读出来和搜得到的都是改后的那句', () => {
  const { writer } = fresh();
  for (const t of ['第一句', '第二句', '第三句']) writer.user(t);
  const find = (word: string) => searchArchive(ledger, word, 9).map((e) => e.text);
  expect(find('第二句')).toEqual(['第二句']);
  const file = jsonl()[0] as string;
  writeFileSync(file, readFileSync(file, 'utf8').replace('第二句', '被改过'));
  writer.user('第四句');
  expect(readArchiveLines(dir).map((e) => e.text)).toEqual(['第一句', '被改过', '第三句', '第四句']);
  expect(find('第二句')).toEqual([]);
  expect(find('被改过')).toEqual(['被改过']);
  expect(find('第四句')).toEqual(['第四句']);
});
