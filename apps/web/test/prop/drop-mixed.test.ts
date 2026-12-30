import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { forAll } from '../../../core/test/prop/kit.ts';
import { json, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

const kinds = ['ok', 'ok', 'empty', 'unreadable', 'gone', 'folder'] as const;
type Kind = (typeof kinds)[number];
/** unreadable 是挂之前就读不了；gone 是挂上了、发之前被挪走。 */
const fileOf = (kind: Kind, name: string) => ({ name, size: kind === 'empty' ? 0 : 3, lost: kind === 'gone',
  slice: () => ({ arrayBuffer: () => kind === 'unreadable' ? Promise.reject(new Error('NotReadableError')) : Promise.resolve(new ArrayBuffer(1)) }) }) as unknown as File;
const item = (kind: Kind, name: string) => kind === 'folder'
  // 浏览器里文件夹也给得出一个 0 字节、读不了的 File。
  ? { kind: 'file', getAsFile: () => fileOf('empty', name), webkitGetAsEntry: () => ({ isDirectory: true, name, createReader: () => ({ readEntries: (ok: (l: unknown[]) => void) => ok([]) }) }) }
  : { kind: 'file', getAsFile: () => fileOf(kind, name), webkitGetAsEntry: () => ({ isDirectory: false, name }) };
class Reader {
  result = ''; error: Error | null = null; onload = () => {}; onerror = () => {};
  readAsDataURL(file: File & { lost: boolean }) { queueMicrotask(() => { if (file.lost) { this.error = new Error('gone'); this.onerror(); } else { this.result = 'data:x;base64,YWJj'; this.onload(); } }); }
}

it('拖进来的东西只有读得了的非空文件挂成附件、文件夹挂成路径卡，发送不会因为附件失败', async () => {
  const seen: Record<string, number> = {}; let sends = 0; let n = 0;
  await forAll((d) => ({ items: d.list(() => d.pick(kinds), 1, 5), text: d.pick(['', '看看这个']) }), async ({ items, text }) => {
    vi.stubGlobal('FileReader', Reader);
    const { core, open } = world();
    core.hold = call => {
      if (call.path !== '/api/folders/locate') return undefined;
      const { name } = JSON.parse(call.body) as { name: string };
      return Promise.resolve(json({ name, path: `/x/${name}`, label: name }));
    };
    const board = await open();
    const named = items.map(kind => ({ kind, name: `${kind}-${++n}` }));
    for (const { kind } of named) seen[kind] = (seen[kind] ?? 0) + 1;
    const main = board.all().find(e => e.type === 'main') as unknown as { props: { onDrop: (e: unknown) => void } };
    main.props.onDrop({ preventDefault() {}, stopPropagation() {}, dataTransfer: { types: ['Files'], items: named.map(x => item(x.kind, x.name)) } });
    await tick(board);
    const want = (...ks: Kind[]) => named.filter(x => ks.includes(x.kind)).map(x => x.name);
    // main 的附件记在模块里，跨例子还在：只认这一例的。
    const mine = (names: string[]) => names.filter(name => named.some(x => x.name === name));
    expect(mine(board.composer().files.map(f => f.name))).toEqual(want('ok', 'gone'));
    expect(board.composer().folders.map(f => f.name)).toEqual(want('folder'));
    while (board.composer().files.some(f => !named.some(x => x.name === f.name))) board.composer().onRemoveFile(0);
    board.composer().onDraft(text); await tick(board);
    board.composer().onSubmit({ preventDefault() {} } as never);
    await tick(board);
    const posted = core.calls.filter(c => c.path === '/api/messages').map(c => JSON.parse(c.body) as { text: string; files?: unknown[]; folders?: unknown[] });
    const something = text !== '' || want('ok', 'folder').length > 0;
    expect(posted.length).toBe(something ? 1 : 0);
    if (something) {
      sends++;
      expect(posted[0]?.text).toBe(text);
      expect(posted[0]?.files?.length ?? 0).toBe(want('ok').length);
      expect(posted[0]?.folders?.length ?? 0).toBe(want('folder').length);
    }
    board.unmount();
  }, { runs: 60 });
  for (const kind of kinds) expect(seen[kind], kind).toBeGreaterThan(10);
  expect(sends).toBeGreaterThan(30);
});
