import type { HeldFolder } from './attach.tsx';
import { dropFiles, fileKeys, loadFiles, storeFiles } from './kept-files.ts';
import type { Reply } from './msg-actions.tsx';
import type { Conversation } from './route.ts';
import { localKeys, readLocal, removeLocal, writeLocal } from './ui-state.ts';

// 没发出去的草稿：字、文件夹、引用、附件是一个整体，按「窗口 + 对话」各记一条，几个窗口谁也不改谁的。
// 开窗口时先接回这个窗口刷新前的，没有就接手别的窗口里最新的一条。接手是整条挪过来；
// 原主人要是还开着，会发现自己那条没了，照自己框里的写回去，于是两边各有一份。
const PREFIX = 'yuan.draft:';
const FILES = 'files:';
/** 这个标签页上一次加载时的窗口号；复制标签页会把它一起复制走。 */
const WIN_KEY = 'yuan.win';
/** 这个标签页发走或清掉了、可别的窗口手上还有同一版的草稿：不再接回来。 */
const DONE_KEY = 'yuan.drafts-done';
const DONE_MAX = 100;
/** 清掉别的窗口的记录后等这么久再看附件还有没有人要：原主人还开着的话已经写回来了。 */
const SETTLE_MS = 2000;

export type Draft = { text: string; folders: HeldFolder[]; reply: Reply | null; files: File[] };
/** rev 是内容的版本，改一次换一个；past 是这份草稿的前身：接手过来、或被别的窗口接手走的那几版。 */
type Row = { text: string; folders: HeldFolder[]; reply: Reply | null; files?: string; names?: string[]; rev: string; past: string[]; from?: string; at: number };
/** 写在别的窗口那条上：这一版已经发出去了。 */
type Sent = { sent: string };
/** reading：附件还没读回来，files 先空着。storing：新附件还没落盘，落了盘整条才写。 */
type Held = Draft & Omit<Row, 'files'> & { key?: string | undefined; reading?: Promise<void> | undefined; storing?: boolean };

const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRow = (v: unknown): v is Row => isObject(v) && 'text' in v && 'rev' in v && 'past' in v;
const isIds = (v: unknown): v is string[] => Array.isArray(v);
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
const session = () => globalThis.sessionStorage as Storage | undefined;
const parseKey = (key: string) => { const [win = '', ...conv] = key.slice(PREFIX.length).split(':'); return { win, conv: conv.join(':') }; };
const allRows = () => localKeys(PREFIX).flatMap(key => { const row = readLocal<Row | null>(key, null, (v): v is Row => isRow(v)); return row ? [{ key, ...parseKey(key), row }] : []; });
const isBlank = (d: Held) => d.text === '' && d.folders.length === 0 && d.reply === null && d.files.length === 0 && d.key === undefined;
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** 没有草稿记录再指着的附件就删掉。 */
const release = (key: string | undefined) => { if (key !== undefined && !allRows().some(({ row }) => row.files === key)) dropFiles(key); };

export type DraftEvents = {
  /** 附件读回来了；lost 是没读回来的那几个的名字。 */
  onFiles: (conv: Conversation, files: File[], lost: string[]) => void;
  /** 同一版草稿在别的窗口发出去了，这里的不要了。 */
  onSent: (conv: Conversation) => void;
};
export type Drafts = ReturnType<typeof openDrafts>;

/** 上次没来得及删的附件（刚发完就关了页）：这会儿没人指着、过一阵还是没人指着，才删。 */
const sweep = () => void fileKeys(FILES).then(keys => {
  const used = new Set(allRows().map(({ row }) => row.files));
  const loose = keys.filter(key => !used.has(key));
  if (loose.length > 0) setTimeout(() => { loose.forEach(release); }, SETTLE_MS);
});

/** 开一个窗口的草稿。at 是启动时停着的那条对话。 */
export function openDrafts(at: Conversation) {
  const win = newId();
  const mine = new Map<Conversation, Held>();
  const events: DraftEvents = { onFiles: () => undefined, onSent: () => undefined };
  // 附件可能在界面挂上之前就读好了：等有人听了再交。
  let start: () => void = () => undefined;
  const started = new Promise<void>(resolve => { start = resolve; });
  const last = readLocal(WIN_KEY, '', (v): v is string => typeof v === 'string', session());
  writeLocal(WIN_KEY, win, session());
  const done = readLocal(DONE_KEY, [], isIds, session());
  const keyOf = (conv: Conversation) => `${PREFIX}${win}:${conv}`;

  /** 整条写下去。附件还没落盘就先不写：记录指着的附件要永远配套。 */
  const write = (conv: Conversation): boolean => {
    const held = mine.get(conv);
    if (!held || held.storing) return false;
    const { text, folders, reply, rev, past, from, at, key, files, names } = held;
    const known = files.length > 0 ? files.map(f => f.name) : names;
    return writeLocal(keyOf(conv), { text, folders, reply, rev, past, at, ...(from !== undefined && { from }), ...(key !== undefined && { files: key }), ...(known?.length && { names: known }) } satisfies Row);
  };
  /** 整条挪到自己名下。没写进去（满了）就不删原来的。 */
  const adopt = ({ key, win: from, conv, row }: ReturnType<typeof allRows>[number]) => {
    const { files, ...rest } = row;
    mine.set(conv, { ...rest, from, past: [...new Set([...row.past, row.rev])], files: [], key: files });
    if (write(conv)) removeLocal(key);
  };
  const read = (conv: Conversation) => {
    const held = mine.get(conv);
    if (!held?.key || held.files.length > 0 || held.reading) return;
    const { key } = held;
    held.reading = Promise.all([loadFiles([key]), started]).then(([all]) => {
      const now = mine.get(conv);
      if (now?.key !== key) return;
      const files = all.get(key) ?? [];
      const lost = files.length > 0 ? [] : now.names ?? [];
      Object.assign(now, { files, reading: undefined, names: undefined, ...(files.length === 0 && { key: undefined }) });
      if (isBlank(now)) finish(conv); else if (files.length === 0) write(conv);
      events.onFiles(conv, files, lost);
    });
  };
  /** 换了附件：先存进新的键，落了盘再把记录指过去，旧的那份没人要了才删。 */
  const stash = async (conv: Conversation, files: File[], old: string | undefined) => {
    const key = FILES + newId();
    const kept = await storeFiles(key, files);
    const now = mine.get(conv);
    if (now?.files !== files) { if (kept) dropFiles(key); return; }
    Object.assign(now, { storing: false, key: kept ? key : undefined });
    write(conv);
    release(old);
  };
  /** 这条没了：发走了或清空了。别的窗口记录里它的前身一起删；那个窗口还开着的话会自己写回去。 */
  const finish = (conv: Conversation, sent = false) => {
    const held = mine.get(conv);
    if (!held) return;
    mine.delete(conv);
    removeLocal(keyOf(conv));
    const seen = new Set([...held.past, held.rev]);
    const olds = allRows().filter(r => r.conv === conv && seen.has(r.row.rev));
    for (const { key, row } of olds) {
      if (sent && row.rev === held.rev) writeLocal(key, { sent: held.rev } satisfies Sent);
      removeLocal(key);
    }
    if (held.past.length > 0) { done.push(...seen); done.splice(0, done.length - DONE_MAX); writeLocal(DONE_KEY, done, session()); }
    const keys = new Set([held.key, ...olds.map(({ row }) => row.files)]);
    if (held.past.length > 0) setTimeout(() => { keys.forEach(release); }, SETTLE_MS); else keys.forEach(release);
  };

  migrate(at);
  for (const row of allRows()) if (row.win === last) adopt(row);
  sweep();

  return {
    /** 换到这条对话：自己的，没有就接手别的窗口里最新的一条。附件随后从 onFiles 来。 */
    enter(conv: Conversation): Draft {
      if (!mine.has(conv)) {
        const others = allRows().filter(r => r.conv === conv && r.win !== win && !done.includes(r.row.rev))
          // 刷新的那一下正好被别的窗口接手走的，先认回来。
          .sort((a, b) => Number(b.row.from === last) - Number(a.row.from === last) || b.row.at - a.row.at);
        if (others[0]) adopt(others[0]);
      }
      read(conv);
      const { text = '', folders = [], reply = null, files = [] } = mine.get(conv) ?? {};
      return { text, folders, reply, files };
    },
    files: (conv: Conversation): File[] => mine.get(conv)?.files ?? [],
    text: (conv: Conversation): string => mine.get(conv)?.text ?? '',
    /** 附件还没读回来：这时发出去会漏掉它们。 */
    reading: (conv: Conversation): boolean => mine.get(conv)?.reading !== undefined,
    ready: (conv: Conversation): Promise<void> => mine.get(conv)?.reading ?? Promise.resolve(),
    /** 改了哪几样就给哪几样；没变就什么都不写。还在认的文件夹（没有 ref）不记。 */
    put(conv: Conversation, part: Partial<Draft>) {
      const old: Held = mine.get(conv) ?? { text: '', folders: [], reply: null, files: [], rev: '', past: [], at: 0 };
      const next: Held = { ...old, ...part, ...(part.folders && { folders: part.folders.filter(f => f.ref) }) };
      const moved = next.files !== old.files && next.files.length + old.files.length > 0;
      if (!moved && next.text === old.text && same(next.folders, old.folders) && same(next.reply, old.reply)) return;
      if (moved) next.key = undefined;
      if (isBlank(next)) { finish(conv); return; }
      delete next.from;
      Object.assign(next, { rev: newId(), at: Date.now(), names: moved ? undefined : next.names, storing: moved ? next.files.length > 0 : old.storing });
      mine.set(conv, next);
      if (moved && next.files.length > 0) void stash(conv, next.files, old.key);
      else { write(conv); if (moved) release(old.key); }
    },
    sent: (conv: Conversation) => finish(conv, true),
    listen(on: DraftEvents) {
      Object.assign(events, on);
      start();
      const onStorage = (event: StorageEvent) => {
        if (!event.key?.startsWith(PREFIX)) return;
        const { win: whose, conv } = parseKey(event.key);
        const held = mine.get(conv);
        if (!held) return;
        const now: unknown = event.newValue === null ? null : JSON.parse(event.newValue);
        if (whose !== win) {
          // 别的窗口接手了我这一版：记下来，我发走时它那份没动过就一起收掉。
          if (isRow(now) && now.rev === held.rev && !held.past.includes(now.rev)) { held.past = [...held.past, now.rev]; write(conv); }
        } else if (now === null) write(conv);
        else if (isObject(now) && 'sent' in now && now.sent === held.rev) { mine.delete(conv); events.onSent(conv); }
      };
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    },
  };
}

// 以前是整份共享的几个键（最早的 yuan.draft 只有一份，归启动时停着的那条），附件在 IndexedDB 的 draft:<对话>。
// 转成一个叫 old 的窗口留下的记录，等着被接手；附件不挪，记录直接指着原来的键。
const OLD = { draft: 'yuan.draft', drafts: 'yuan.drafts', folders: 'yuan.draft-folders', reply: 'yuan.draft-reply' };
function migrate(at: Conversation) {
  const kept = localKeys(OLD.draft);
  if (!Object.values(OLD).some(key => kept.includes(key))) return;
  const texts = readLocal(OLD.drafts, {}, (v): v is Record<string, string> => isObject(v));
  const first = readLocal(OLD.draft, '', (v): v is string => typeof v === 'string');
  const folders = readLocal(OLD.folders, {}, (v): v is Record<string, HeldFolder[]> => isObject(v));
  const reply = readLocal<{ conv: string; reply: Reply } | null>(OLD.reply, null, (v): v is { conv: string; reply: Reply } => isObject(v) && 'conv' in v && 'reply' in v);
  const put = (conv: Conversation) => writeLocal(`${PREFIX}old:${conv}`, {
    text: texts[conv] ?? (conv === at ? first : ''), folders: folders[conv] ?? [], reply: reply?.conv === conv ? reply.reply : null,
    files: `draft:${conv}`, rev: newId(), past: [], at: Date.now(),
  } satisfies Row);
  // 眼前这条先当它有附件，读了没有再说；别的对话只挂了附件、没写字的，列一遍 IndexedDB 才知道。
  const convs = new Set([at, ...Object.keys(texts), ...Object.keys(folders), ...reply ? [reply.conv] : []]);
  if (![...convs].every(put)) return;
  Object.values(OLD).forEach(removeLocal);
  void fileKeys('draft:').then(keys => { for (const key of keys) if (!convs.has(key.slice(6))) put(key.slice(6)); });
}
