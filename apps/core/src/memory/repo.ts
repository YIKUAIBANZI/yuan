import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ConsolidationRun, MemoryBatchEdit, MemoryBatchMeta, MemoryChange, MemoryEdit, MemoryEditMeta, MemoryEditResult, MemoryOp, MemorySnapshot } from '@yuan/shared/memory';
import { isBanzSaid, readArchiveLines } from './archive.ts';
import { isMemoryStatus, itemComment, itemLine, memoryId, parseMemory, serializeMemory, tagLine } from './format.ts';
import type { MemoryItem } from './format.ts';
import { redact } from './redact.ts';
import { ForgetError, wholeId } from './forget.ts';
import { platform } from '../platform/index.ts';

export class MemoryConflict extends Error {
  constructor() { super('记忆内容已变化，请重新读取'); this.name = 'MemoryConflict'; }
}
export class MemoryRejected extends Error {
  readonly reason: 'src_missing' | 'src_unknown' | 'needs_owner_source';
  constructor(reason: MemoryRejected['reason']) { super(reason); this.name = 'MemoryRejected'; this.reason = reason; }
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function singleLine(value: string): void {
  // 只挡冒充行尾元数据的 <!-- m:；主人平时写的箭头和批注不影响解析。
  if (/[\r\n\0]|<!--\s*m:/.test(value)) throw new Error('记忆字段必须是单行，不能包含元数据注释');
}
function sourceIds(ids: string[]): void {
  // 现有工人事件使用 worker:assignment:event；只排除注释中的分隔符。
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id || /[\s,<>\0]/.test(id))) throw new Error('来源 id 无效');
}

// 只由 MemoryWriter 持有并同步调用，不暴露第二个写入入口。
export class MemoryRepo {
  private readonly root: string;
  private readonly dataDir: string;
  private readonly changed: (change: Omit<MemoryChange, keyof import('@yuan/shared').EventBase | 'type'> & { text: string }) => void;
  private readonly now: () => Date;
  constructor(dataDir: string, changed: MemoryRepo['changed'], now: () => Date) {
    this.dataDir = dataDir; this.root = join(dataDir, 'memory'); this.changed = changed; this.now = now;
  }

  private git(args: string[]): string {
    // 不继承模型 key、GIT_* 注入或用户 hooks/签名/全局配置。
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', this.root, ...args], {
      env: { PATH: process.env.PATH, HOME: this.dataDir, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  private assertRoot(): void {
    if (existsSync(this.root) && (lstatSync(this.root).isSymbolicLink() || !lstatSync(this.root).isDirectory())) throw new Error('memory 根目录不允许软链');
    const gitDir = join(this.root, '.git');
    if (existsSync(gitDir) && (lstatSync(gitDir).isSymbolicLink() || !lstatSync(gitDir).isDirectory())) throw new Error('memory 必须使用独立 git 仓库');
  }

  private path(file: string): string {
    this.assertRoot();
    if (!file || isAbsolute(file) || file.split(/[\\/]/).some(part => part === '..' || part.startsWith('.'))
      || !file.endsWith('.md') || /[\r\n\0\\]/.test(file)) throw new Error('记忆路径越界或不是 Markdown 文件');
    const target = resolve(this.root, file); const root = realpathSync(this.root);
    let parent = target;
    // 对尚未创建的文件也检查最近的已有祖先，阻止软链目录出界。
    while (!existsSync(parent)) {
      try { if (lstatSync(parent).isSymbolicLink()) throw new Error('记忆路径存在悬空软链'); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      const next = dirname(parent); if (next === parent) throw new Error('记忆路径越界'); parent = next;
    }
    const resolved = realpathSync(parent); const rel = relative(root, resolved);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.split(sep).some(part => part.startsWith('.'))) throw new Error('记忆软链越界');
    return target;
  }

  private initial(file: string): string {
    const name = file === 'MEMORY.md' ? '记忆目录' : file === 'profile.md' ? '主人档案' : file === 'preferences.md' ? '主人偏好' : file.slice(0, -3);
    const head = `---\nname: ${JSON.stringify(name)}\ndescription: 长期记忆\nupdated: ${this.now().toISOString().slice(0, 10)}\n---\n`;
    // SPEC 6.1：目录每个文件一行"路径 + 一句话描述"，两个常驻文件一开始就在。
    return file === 'MEMORY.md' ? `${head}- profile.md — 主人档案：身份、日程、在做的项目\n- preferences.md — 主人偏好：饮食、沟通、做事方式\n` : head;
  }

  ensure(): void {
    this.assertRoot(); mkdirSync(this.root, { recursive: true });
    if (existsSync(join(this.root, '.git'))) return;
    this.git(['init']);
    this.git(['config', '--local', 'user.name', 'yuan']); this.git(['config', '--local', 'user.email', 'yuan@localhost']);
    for (const file of ['MEMORY.md', 'profile.md', 'preferences.md']) {
      const path = this.path(file);
      if (!existsSync(path)) writeFileSync(path, this.initial(file), { flag: 'wx' });
    }
    this.assertTree();
    this.git(['add', '-A']); this.git(['commit', '-m', 'initialize memory']);
  }

  // 不走进 .git：git 会在后台收拾自己的文件夹，走到一半没了就整个报错，那次记忆写不进去。
  private entries() {
    return readdirSync(this.root, { withFileTypes: true }).filter(e => e.name !== '.git')
      .flatMap(e => e.isDirectory() ? [e, ...readdirSync(join(this.root, e.name), { recursive: true, withFileTypes: true })] : [e]);
  }

  // git add -A 会遍历整个目录，所以手改文件也不能通过软链带出界。
  private assertTree(): void {
    this.assertRoot();
    for (const entry of this.entries()) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isSymbolicLink()) {
        const rel = relative(realpathSync(this.root), realpathSync(path));
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.split(sep).some(part => part.startsWith('.'))) throw new Error('记忆软链越界');
      }
    }
  }

  read(file: string): MemorySnapshot {
    this.ensure();
    const path = this.path(file);
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    return { text, hash: hash(text) };
  }

  commitHumanEdits(): boolean {
    this.ensure(); this.assertTree();
    if (!this.git(['status', '--porcelain', '--untracked-files=all']).trim()) return false;
    this.git(['add', '-A']);
    const files = this.git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
    // 上次提交没成、文件已经放回去的，暂存区还留着改动，加完就什么都没有了。
    if (!files.length) return false;
    this.git(['commit', '-m', 'human edit']);
    this.changed({ actor: 'banz', text: `提交主人手改记忆：${files.join('、')}`, file: files.length === 1 ? files[0] ?? '.' : '.',
      item_ids: [], commit: this.git(['rev-parse', 'HEAD']).trim(), src_event_ids: [] });
    return true;
  }

  // 仅供 Writer 的已确认 forget 路径使用；缺工具时在任何改写/手改提交前失败。
  forgetPreflight(): void {
    try {
      execFileSync('git', ['filter-repo', '--version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: this.dataDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    } catch { throw new ForgetError('filter_repo_missing', 'preflight'); }
  }

  forgetCommit(message: string): string {
    this.ensure(); this.assertTree(); this.git(['add', '-A']); this.git(['commit', '--allow-empty', '-m', message]);
    return this.git(['rev-parse', 'HEAD']).trim();
  }

  forgetHead(): string { return this.git(['rev-parse', 'HEAD']).trim(); }
  forgetRollbackTombstone(head: string): void {
    this.git(['reset', '--mixed', head]);
    this.git(['reflog', 'expire', '--expire=now', '--all']); this.git(['gc', '--prune=now']);
  }

  forgetFilterHistory(terms: string[], eventIds: string[], itemIds: string[] = []): void {
    const temporary = mkdtempSync(join(tmpdir(), 'yuan-forget-'));
    const textFile = join(temporary, 'text'); const messageFile = join(temporary, 'message');
    // filter-repo 按 bytes 运行；全部转为十六进制正则，关键词里的 regex:/==>/反斜线都是普通文字。
    const hex = (text: string) => [...Buffer.from(text)].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('');
    const token = (id: string) => wholeId(hex(id));
    // 和 splitLines 一个切法：孤立的回车也算换行。
    const start = '(?<![^\\r\\n])'; const rest = '[^\\r\\n]*';
    const sourceLines = eventIds.map(id => `regex:${start}${rest}${token(id)}${rest}==>[已忘掉]`);
    const replacements = terms.map(term => `regex:${hex(term)}==>[已忘掉]`);
    // 现在的文件里整行删的，历史里也整行删：留个空壳，撤那次整理时会和旁边的行撞上；留着删掉那条的旧版本，一撤又回来了。
    const drop = (head: string, hits: string[]) => hits.map(hit => `regex:${start}${head}${rest}${hit}${rest}(?:\\r\\n|\\n|\\r|\\Z)==>`);
    // 墓碑也在这个仓库里，关键词碰巧撞上它的哈希时只擦字，不能把整条墓碑删了。
    const gone = [...drop('- ', [...eventIds, ...itemIds.map(id => `m:${id}`)].map(token)), ...drop('(?!\\{"tombstone_id":)', terms.map(hex))];
    // 上次跑过的标记放过一天，filter-repo 会停下来问要不要接着上次，这里没人答。
    const ran = join(this.root, '.git', 'filter-repo', 'already_ran'); if (existsSync(ran)) unlinkSync(ran);
    try {
      writeFileSync(textFile, [...gone, ...sourceLines, ...replacements].join('\n') + '\n', { mode: 0o600, flag: 'wx' });
      const sourceMessages = eventIds.map(id => `regex:(?s)\\A(?=.*src: ${token(id)}).*\\Z==>[已忘掉]`);
      writeFileSync(messageFile, [...sourceMessages, ...sourceLines, ...replacements, ...eventIds.map(id => `regex:${token(id)}==>[已忘掉]`)].join('\n') + '\n', { mode: 0o600, flag: 'wx' });
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', this.root,
        'filter-repo', '--force', '--replace-text', textFile, '--replace-message', messageFile], {
        encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: this.dataDir, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
      this.git(['reflog', 'expire', '--expire=now', '--all']); this.git(['gc', '--prune=now', '--aggressive']);
    } finally {
      for (const file of [textFile, messageFile]) if (existsSync(file)) unlinkSync(file);
      rmdirSync(temporary);
    }
  }

  /** 最近一次改写历史时，旧提交号对应的新提交号；整个没了的是 null。 */
  rewrittenCommits(): Map<string, string | null> {
    const file = join(this.root, '.git', 'filter-repo', 'commit-map');
    if (!existsSync(file)) return new Map();
    return new Map(readFileSync(file, 'utf8').trim().split('\n').slice(1).map(line => {
      const [old = '', now = ''] = line.split(' '); return [old, /^0+$/.test(now) ? null : now];
    }));
  }

  /** 这个提交里有没有动到哪一条记忆。 */
  changesItems(commit: string): boolean { return /^[+-]- .*<!--\s*m:/m.test(this.git(['show', '--format=', '--unified=0', commit])); }

  private validate(item: MemoryItem, by: MemoryEditMeta['by']): void {
    // 不查 item.text：新写的字在各操作里查过，剩下的是文件里本来就有的，主人写了什么都不能让整理一直失败。
    if (item.status && !isMemoryStatus(item.status)) throw new Error('记忆状态无效');
    sourceIds(item.src);
    if (by !== 'yuan') return;
    if (!item.src.length) throw new MemoryRejected('src_missing');
    const events = new Map(readArchiveLines(this.dataDir).map(event => [event.event_id, event]));
    if (item.src.some(id => !events.has(id))) throw new MemoryRejected('src_unknown');
    // D26①：亲口说只认 Banz 的 user_message；元的回复（含守卫改写文本）、工人、工具摘要一条都不能混进 stated/confirmed 的依据。
    if ((item.status === 'stated' || item.status === 'confirmed') && !item.src.every(id => isBanzSaid(events.get(id)))) throw new MemoryRejected('needs_owner_source');
  }

  private applyOps(text: string, ops: MemoryOp[], meta: MemoryEditMeta, knownIds?: Set<string>): { text: string; ids: string[]; sources: string[] } {
    let doc = parseMemory(text); const ids: string[] = []; const sources = new Set(meta.srcEventIds);
    const eol = doc.lines.find(line => line.eol)?.eol ?? '\n';
    for (const op of ops) {
      if (op.type === 'add') {
        singleLine(op.section); if (!op.section.trim() || !isMemoryStatus(op.status)) throw new Error('记忆小节或状态无效');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(op.at)) throw new Error('记忆日期无效');
        singleLine(op.text);
        const item: MemoryItem = { section: op.section, lineIndex: -1, text: redact(op.text).text, status: op.status, src: op.src, at: op.at, by: meta.by, id: op.id ?? memoryId(this.now().getTime()) };
        if (!/^[0-9A-Z]+$/.test(item.id ?? '') || doc.items.some(i => i.id === item.id)) throw new Error('记忆 id 无效或重复');
        this.validate(item, meta.by);
        const heading = doc.lines.findIndex(line => line.raw === `## ${op.section}`);
        let index = doc.lines.length;
        if (heading < 0) {
          if (doc.lines.at(-1) && !doc.lines.at(-1)?.eol) {
            const last = doc.lines.at(-1); if (last) last.eol = eol;
          }
          doc.lines.push({ raw: `## ${op.section}`, eol }); index = doc.lines.length;
        } else {
          const next = doc.lines.findIndex((line, i) => i > heading && /^## /.test(line.raw));
          if (next >= 0) index = next;
        }
        const previous = doc.lines[index - 1]; if (previous && !previous.eol) previous.eol = eol;
        doc.lines.splice(index, 0, { raw: itemLine(item.status, item.text, itemComment(item)), eol });
        ids.push(item.id ?? ''); item.src.forEach(src => sources.add(src));
      } else if (op.type === 'update' || op.type === 'supersede' || op.type === 'backfill_id') {
        const item = doc.items.find(item => op.type === 'backfill_id' ? item.lineIndex === op.lineIndex : item.id === op.id);
        if (!item) throw new Error('记忆条目不存在');
        const line = doc.lines[item.lineIndex]; if (!line) throw new Error('记忆行不存在');
        if (op.type === 'backfill_id') {
          if (item.id) throw new Error('该行已有 id');
          item.id = op.id ?? memoryId(this.now().getTime());
          if (!/^[0-9A-Z]+$/.test(item.id) || doc.items.some(i => i !== item && i.id === item.id)) throw new Error('记忆 id 无效或重复');
          const human = item.by === 'human';
          item.src = human ? [] : [...meta.srcEventIds]; item.by = human ? 'banz' : meta.by; item.at = this.now().toISOString().slice(0, 10);
          this.validate(item, item.by);
          line.raw = tagLine(line.raw, item);
        } else {
          if (op.type === 'supersede') {
            if (op.by === item.id || !doc.items.some(candidate => candidate.id === op.by) && !knownIds?.has(op.by)) throw new Error('取代条目不存在或指向自身');
            item.status = `superseded→${op.by}`;
          } else {
            if (op.text !== undefined) { singleLine(op.text); item.text = redact(op.text).text; }
            if (op.status !== undefined) item.status = op.status;
          }
          item.by = meta.by; item.at ??= this.now().toISOString().slice(0, 10);
          // update 没有单独的 src 字段，本次依据通过 meta 补充，保留旧出处。
          item.src = [...new Set([...item.src, ...(op.type === 'update' ? op.src ?? meta.srcEventIds : meta.srcEventIds)])];
          // 晋升或改写 stated/confirmed 时，依据只留 Banz 原话（D26①）；元的建议原文不再挂成"亲口说"的来源。
          if (meta.by === 'yuan' && (item.status === 'stated' || item.status === 'confirmed')) {
            const events = new Map(readArchiveLines(this.dataDir).map(event => [event.event_id, event]));
            const said = item.src.filter(id => !events.has(id) || isBanzSaid(events.get(id))); if (said.length) item.src = said;
          }
          this.validate(item, meta.by);
          line.raw = itemLine(item.status, item.text, itemComment(item));
        }
        ids.push(item.id ?? ''); item.src.forEach(src => sources.add(src));
      } else throw new Error('不支持的记忆操作（没有 delete）');
      doc = parseMemory(serializeMemory(doc));
    }
    return { text: serializeMemory(doc), ids, sources: [...sources] };
  }

  private atomicWrite(file: string, text: string): void {
    const path = this.path(file); mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${randomBytes(6).toString('hex')}`;
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    // 写临时文件后再验证路径，rename 不会跟随目标文件软链。
    this.path(file); platform.files.rename(temporary, path);
  }

  /** 写文件和提交是一步：提交不成就把文件放回去，不然下次会当成主人手改交上去，重做又多出一份。调用前都先 commitHumanEdits。 */
  private save(files: { file: string; text: string }[], message: string): string {
    const before = files.map(({ file }) => ({ path: this.path(file), file, text: existsSync(this.path(file)) ? readFileSync(this.path(file), 'utf8') : null }));
    try {
      for (const { file, text } of files) this.atomicWrite(file, text);
      this.git(['add', '-A']); this.git(['commit', '--allow-empty', '-m', message]);
    } catch (error) {
      for (const { path, file, text } of before) if (text !== null) this.atomicWrite(file, text); else if (existsSync(path)) unlinkSync(path);
      throw error;
    }
    return this.git(['rev-parse', 'HEAD']).trim();
  }

  // op 随记忆内容同一次 git commit 持久化，补齐 commit 后、回执前崩溃的窗口。
  private priorOp(op?: string): (MemoryEditResult & { file: string }) | undefined {
    if (!op) return undefined;
    singleLine(op);
    const commits = this.git(['log', '--format=%H', '--fixed-strings', `--grep=Memory-Op: ${op}`]).trim().split('\n').filter(Boolean);
    for (const commit of commits) {
      const lines = this.git(['show', '-s', '--format=%B', commit]).split('\n');
      if (!lines.includes(`Memory-Op: ${op}`)) continue;
      const file = lines.find(l => l.startsWith('Memory-File: '))?.slice(13);
      const ids = lines.find(l => l.startsWith('Memory-Items: '))?.slice(14);
      if (file && ids !== undefined) return { commit, file: JSON.parse(file) as string, itemIds: JSON.parse(ids) as string[] };
    }
  }

  replace(file: string, baseHash: string, text: string): MemorySnapshot & { commit: string } {
    this.ensure(); this.path(file); this.commitHumanEdits();
    if (this.read(file).hash !== baseHash) throw new MemoryConflict();
    const next = redact(text).text;
    if (this.read(file).text === next) return { ...this.read(file), commit: this.git(['rev-parse', 'HEAD']).trim() };
    const index = !existsSync(this.path(file)) && file !== 'MEMORY.md' ? this.read('MEMORY.md') : undefined;
    if (this.read(file).hash !== baseHash) throw new MemoryConflict();
    const commit = this.save([{ file, text: next }, ...index ? [{ file: 'MEMORY.md', text: `${index.text}${index.text && !index.text.endsWith('\n') ? '\n' : ''}- ${file} — 主人看板编辑\n` }] : []], `board edit: ${file}`);
    this.changed({ actor: 'banz', text: `看板编辑记忆：${file}`, file, item_ids: [], commit, src_event_ids: [] });
    return { text: next, hash: hash(next), commit };
  }

  apply(edit: MemoryEdit): MemoryEditResult {
    // 路径先查，避免越界请求触发任何 git/手改副作用。
    this.ensure(); this.path(edit.file);
    const prior = this.priorOp(edit.opId); if (prior) return prior;
    this.commitHumanEdits();
    const current = this.read(edit.file);
    if (current.hash !== edit.baseHash) throw new MemoryConflict();
    if (edit.by !== 'yuan' && edit.by !== 'banz') throw new Error('记忆作者无效');
    sourceIds(edit.srcEventIds); singleLine(edit.message);
    const updated = this.applyOps(current.text || this.initial(edit.file), edit.ops, edit);
    if (updated.text === current.text) return { commit: this.git(['rev-parse', 'HEAD']).trim(), itemIds: updated.ids };
    let index: MemorySnapshot | undefined;
    let indexText: string | undefined;
    if (!existsSync(this.path(edit.file)) && edit.file !== 'MEMORY.md') {
      index = this.read('MEMORY.md');
      indexText = `${index.text}${index.text && !index.text.endsWith('\n') ? '\n' : ''}- ${edit.file} — ${redact(edit.message).text}\n`;
    }
    // 校验之后、真正落盘之前再比一次；同步单写入者不跨 await。
    if (this.read(edit.file).hash !== edit.baseHash || (index && this.read('MEMORY.md').hash !== index.hash)) throw new MemoryConflict();
    const message = `${redact(edit.message).text}\n\n${updated.sources.map(id => `src: ${id}`).join('\n')}${edit.opId ? `\n\nMemory-Op: ${edit.opId}\nMemory-File: ${JSON.stringify(edit.file)}\nMemory-Items: ${JSON.stringify(updated.ids)}` : ''}`;
    const commit = this.save([{ file: edit.file, text: updated.text }, ...indexText !== undefined ? [{ file: 'MEMORY.md', text: indexText }] : []], message);
    this.changed({ actor: edit.by, text: redact(edit.message).text, file: edit.file, item_ids: updated.ids, commit, src_event_ids: updated.sources });
    return { commit, itemIds: updated.ids };
  }

  files(): { file: string; text: string; hash: string }[] {
    this.ensure(); this.assertTree();
    return this.entries()
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && !relative(this.root, join(entry.parentPath, entry.name)).split(sep).some(p => p.startsWith('.')))
      .map(entry => relative(this.root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort()
      .map(file => ({ file, ...this.read(file) }));
  }

  applyBatch(edits: MemoryBatchEdit[], meta: MemoryBatchMeta): MemoryEditResult {
    sourceIds(meta.srcEventIds);
    if (!meta.srcEventIds.length) throw new MemoryRejected('src_missing');
    this.ensure();
    for (const edit of edits) this.path(edit.file);
    if (new Set(edits.map(e => e.file)).size !== edits.length) throw new Error('批内文件重复');
    if (meta.by !== 'yuan') throw new Error('整理 batch 只允许 yuan');
    sourceIds(meta.srcEventIds);
    if (!meta.srcEventIds.length) throw new MemoryRejected('src_missing');
    const sources = new Set(meta.srcEventIds);
    const events = new Set(readArchiveLines(this.dataDir).map(e => e.event_id));
    if (meta.srcEventIds.some(id => !events.has(id))) throw new MemoryRejected('src_unknown');
    singleLine(meta.message);
    this.commitHumanEdits();
    for (const check of meta.checks ?? []) if (this.read(check.file).hash !== check.hash) throw new MemoryConflict();
    const knownIds = new Set([...this.files().flatMap(f => parseMemory(f.text).items.flatMap(i => i.id ? [i.id] : [])), ...edits.flatMap(e => e.ops.flatMap(op => (op.type === 'add' || op.type === 'backfill_id') && op.id ? [op.id] : []))]);
    const updates = edits.map(edit => {
      const current = this.read(edit.file);
      if (current.hash !== edit.baseHash) throw new MemoryConflict();
      const next = this.applyOps(current.text || this.initial(edit.file), edit.ops, { ...meta, srcEventIds: edit.srcEventIds ?? [] }, knownIds);
      next.sources.forEach(id => sources.add(id));
      return { ...edit, ...next, fresh: !existsSync(this.path(edit.file)) };
    });
    const index = this.read('MEMORY.md'); let indexText = index.text;
    for (const next of updates.filter(u => u.fresh && u.file !== 'MEMORY.md')) indexText += `${indexText.endsWith('\n') ? '' : '\n'}- ${next.file} — 整理的长期记忆\n`;
    for (const check of meta.checks ?? []) if (this.read(check.file).hash !== check.hash) throw new MemoryConflict();
    for (const edit of edits) if (this.read(edit.file).hash !== edit.baseHash) throw new MemoryConflict();
    if (this.read('MEMORY.md').hash !== index.hash) throw new MemoryConflict();
    if (updates.some(u => u.file === 'MEMORY.md') && indexText !== index.text) throw new Error('不能同时改目录和新建文件');
    // 所有文件和来源先校验完成，再同步落盘；不会在 await 期间留下半批修改。
    const run = meta.run;
    const message = `${redact(meta.message).text}\n\n${[...sources].map(id => `src: ${id}`).join('\n')}${run ? `\n\nConsolidation-Run: ${JSON.stringify(run)}\nSeq-Range: ${run.device_id} ${run.from_seq}..${run.to_seq}` : ''}`;
    const commit = this.save([...updates, ...indexText !== index.text ? [{ file: 'MEMORY.md', text: indexText }] : []], message); const itemIds = updates.flatMap(u => u.ids);
    this.changed({ actor: 'yuan', text: redact(meta.message).text, file: updates.length === 1 ? updates[0]?.file ?? '.' : '.', item_ids: itemIds, commit, src_event_ids: [...sources] });
    return { commit, itemIds };
  }

  consolidationCommits(): { commit: string; device: string; from: number; to: number; run?: ConsolidationRun }[] {
    this.ensure();
    const output = this.git(['log', '--format=%H%x00%B%x00', '--grep=^Seq-Range: ']);
    const parts = output.split('\0'); const commits: ReturnType<MemoryRepo['consolidationCommits']> = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const commit = parts[i]?.trim() ?? ''; const message = parts[i + 1] ?? '';
      const trailer = /^Seq-Range: (\S+) (\d+)\.\.(\d+)$/m.exec(message);
      if (!trailer || !/^[a-f0-9]{40}$/.test(commit)) continue;
      let run: ConsolidationRun | undefined;
      try { run = JSON.parse(/^Consolidation-Run: (.+)$/m.exec(message)?.[1] ?? 'null') as ConsolidationRun | undefined; } catch { /* 老提交只恢复进度。 */ }
      commits.push({ commit, device: trailer[1] ?? '', from: Number(trailer[2]), to: Number(trailer[3]), ...(run && { run }) });
    }
    return commits.reverse();
  }

  /** 撤掉一次整理：出一个新提交，不改历史。之后又改过同几行就撤不了，仓库回到原样。
   * 提交信息不带 Seq-Range，consolidationCommits 不会把它当成一次整理，进度也就不回退。 */
  revertConsolidation(commit: string): { commit: string } {
    this.ensure(); this.commitHumanEdits();
    // 提交不在了要照实报，不能混进下面的「之后又改过」。
    this.git(['cat-file', '-e', `${commit}^{commit}`]);
    try { this.git(['revert', '--no-commit', commit]); }
    catch { this.git(['reset', '--hard', 'HEAD']); throw new MemoryConflict(); }
    this.git(['commit', '--allow-empty', '-m', `revert consolidation ${commit.slice(0, 12)}\n\nReverts: ${commit}`]);
    const head = this.git(['rev-parse', 'HEAD']).trim();
    this.changed({ actor: 'banz', text: `撤回了一次整理：${commit.slice(0, 12)}`, file: '.', item_ids: [], commit: head, src_event_ids: [] });
    return { commit: head };
  }

  // 整份写、一次提交；不进 MEMORY.md 目录，不发 memory_change：它只给工人看。
  writeRepoNotes(file: string, text: string, sources: string[]): { commit: string } {
    if (!file.startsWith('repos/')) throw new Error('仓库经验只写 repos/');
    sourceIds(sources); this.ensure(); this.commitHumanEdits();
    if (this.read(file).text !== text) {
      this.save([{ file, text }], `repo notes: ${file}${sources.length ? `\n\n${sources.map(id => `src: ${id}`).join('\n')}` : ''}`);
    }
    return { commit: this.git(['rev-parse', 'HEAD']).trim() };
  }

  edit(file: string, build: (current: MemorySnapshot) => MemoryOp[], meta: MemoryEditMeta): MemoryEditResult {
    this.ensure();
    const prior = this.priorOp(meta.opId); if (prior) return prior;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = this.read(file); const ops = build(current);
      try { return this.apply({ file, baseHash: current.hash, ops, ...meta }); }
      catch (error) { if (!(error instanceof MemoryConflict) || attempt === 2) throw error; }
    }
    throw new MemoryConflict();
  }
}
