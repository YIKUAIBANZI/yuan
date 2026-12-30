import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';
import { deferred, json, side, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

type Board = Awaited<ReturnType<ReturnType<typeof world>['open']>>;
const el = (board: Board, type: string) => board.all().find(e => e.type === type) as unknown as { props: Record<string, (e: unknown) => unknown> };
const dropFolder = (board: Board, name: string) => el(board, 'main').props.onDrop?.({ preventDefault() {}, stopPropagation() {}, dataTransfer: { types: ['Files'], items: [{ kind: 'file', getAsFile: () => null,
  webkitGetAsEntry: () => ({ isDirectory: true, name, createReader: () => ({ readEntries: (ok: (l: unknown[]) => void) => ok([]) }) }) }] } });
const located = (body: string) => { const { name } = JSON.parse(body) as { name: string }; return json({ name, path: `/x/${name}`, label: name }); };
/** 读得完与否由测试决定的文件。 */
const slowFile = (name: string) => { const read = deferred<ArrayBuffer>(); return { file: { name, size: 3, slice: () => ({ arrayBuffer: () => read.promise }) } as unknown as File, done: () => read.resolve(new ArrayBuffer(1)) }; };

let run = 0;
type Held = { text: string; files: string[]; folders: string[] };
const blank = (): Held => ({ text: '', files: [], folders: [] });

it('草稿、附件、文件夹各对话各记各的，读文件多慢、怎么切换和刷新都一样', async () => {
  let checked = 0; let lateElsewhere = 0; let overlapped = 0; let reloads = 0;
  const gen = (d: Draw) => d.list(() => ({ op: d.pick(['type', 'attach', 'attach', 'finish', 'finish', 'switch', 'switch', 'folder', 'remove', 'reload'] as const), n: d.int(0, 5) }), 4, 16);
  await forAll(gen, async (steps) => {
    const ids = ['main', `d${++run}a`, `d${run}b`];
    const { core, open } = world({ convs: ids.slice(1).map(id => side(id, { title: 't' })) });
    core.hold = call => call.path === '/api/folders/locate' ? Promise.resolve(located(call.body)) : undefined;
    let board = await open();
    const model = new Map(ids.map(id => [id, blank()]));
    const reading: { conv: string; names: string[]; done: () => void }[] = [];
    let conv = 'main'; let seq = 0;
    const check = () => {
      const want = model.get(conv) as Held; const got = board.composer();
      expect(got.draft).toBe(want.text);
      // main 的附件留在模块里，跨例子也在，只认这一例挂的。
      expect(got.files.map(f => f.name).filter(n => n.startsWith(`f${run}-`)).sort()).toEqual([...want.files].sort());
      expect(got.folders.map(f => f.name)).toEqual(want.folders);
      checked++;
    };
    const finish = async (i: number) => {
      const [batch] = reading.splice(i, 1); if (!batch) return;
      if (batch.conv !== conv) lateElsewhere++;
      batch.done(); await tick(board);
      model.get(batch.conv)?.files.push(...batch.names);
    };
    for (const { op, n } of steps) {
      const want = model.get(conv) as Held;
      if (op === 'type') { want.text = ['', '甲', '乙乙', '丙 丙'][n % 4] as string; board.composer().onDraft(want.text); }
      if (op === 'attach') {
        if (reading.some(r => r.conv === conv)) overlapped++;
        const files = Array.from({ length: 1 + n % 2 }, () => slowFile(`f${run}-${++seq}`));
        board.composer().onFiles(files.map(f => f.file));
        reading.push({ conv, names: files.map(f => f.file.name), done: () => files.forEach(f => f.done()) });
      }
      if (op === 'finish' && reading.length) await finish(n % reading.length);
      if (op === 'switch') { conv = ids[n % 3] as string; board.sidebar().onOpen(conv); }
      if (op === 'folder') { const name = `dir${++seq}`; await dropFolder(board, name); want.folders.push(name); }
      if (op === 'remove' && board.composer().files.length) { const at = n % board.composer().files.length; const gone = board.composer().files[at]?.name; board.composer().onRemoveFile(at); want.files = want.files.filter(f => f !== gone); }
      // 附件在真浏览器里另存 IndexedDB，这里没有：哪条挂着文件就不刷新。
      if (op === 'reload' && !reading.length && [...model.values()].every(h => !h.files.length)) { while (reading.length) await finish(0); board.unmount(); board = await open(); reloads++; }
      await tick(board); check();
    }
    while (reading.length) await finish(0);
    for (const id of ids) { conv = id; board.sidebar().onOpen(id); await tick(board); check(); }
    for (const id of ids) { board.sidebar().onOpen(id); await tick(board); while (board.composer().files.length) board.composer().onRemoveFile(0); }
    board.unmount();
  }, { runs: 34 });
  expect(checked).toBeGreaterThan(300);
  expect(lateElsewhere).toBeGreaterThan(5);
  expect(overlapped).toBeGreaterThan(5);
  expect(reloads).toBeGreaterThan(5);
});

it('没说过话的旁聊，只有框里字、文件、文件夹全空时走开才收掉', async () => {
  let kept = 0; let archived = 0; let bridged = 0; let reloads = 0;
  const gen = (d: Draw) => d.list(() => ({ op: d.pick(['type', 'attach', 'folder', 'remove', 'leave', 'enter', 'bridge', 'reload'] as const), n: d.int(0, 3) }), 2, 10);
  await forAll(gen, async (steps) => {
    const id = `s${++run}`;
    const { core, open } = world({ convs: [side(id)] });
    core.hold = call => call.path === '/api/folders/locate' ? Promise.resolve(located(call.body)) : undefined;
    let board = await open();
    const gone = () => core.calls.filter(c => c.path === `/api/conversations/${id}/archive`).length;
    let inside = false; let want = blank(); let expected = 0; let seq = 0;
    const leave = () => { if (inside && !want.text.trim() && !want.files.length && !want.folders.length) expected++; else if (inside) kept++; inside = false; };
    for (const { op, n } of [{ op: 'enter' as const, n: 0 }, ...steps, { op: 'leave' as const, n: 0 }]) {
      if (expected) break;
      if (op === 'enter') { board.sidebar().onOpen(id); inside = true; }
      if (op === 'leave') { leave(); board.sidebar().onOpen('main'); }
      if (op === 'bridge') {
        const empty = inside && !want.text.trim() && !want.files.length && !want.folders.length;
        if (inside) bridged++;
        if (empty) leave();
        board.sidebar().onBridge('muse' as never); await tick(board); board.sidebar().onOpen(inside ? id : 'main');
      }
      if (inside && op === 'type') { want.text = ['', '  ', '字', ' 字 '][n] as string; board.composer().onDraft(want.text); }
      if (inside && op === 'attach') { const f = slowFile(`s${run}-${++seq}`); board.composer().onFiles([f.file]); f.done(); want.files.push(f.file.name); }
      if (inside && op === 'folder') { const name = `dir${++seq}`; await dropFolder(board, name); want.folders.push(name); }
      if (inside && op === 'remove') {
        if (board.composer().files.length) { board.composer().onRemoveFile(0); want.files.shift(); }
        else if (board.composer().folders.length) { board.composer().onRemoveFolder((board.composer().folders[0] as { key: string }).key); want.folders.shift(); }
      }
      // 附件在真浏览器里另存 IndexedDB，这里没有；带着附件不刷新。
      if (op === 'reload' && !want.files.length) { board.unmount(); board = await open(); reloads++; }
      await tick(board);
      expect(gone()).toBe(expected);
    }
    archived += expected; want = blank(); board.unmount();
  }, { runs: 50 });
  expect(kept).toBeGreaterThan(20);
  expect(archived).toBeGreaterThan(20);
  expect(bridged).toBeGreaterThan(5);
  expect(reloads).toBeGreaterThan(5);
});
