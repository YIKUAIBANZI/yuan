// 两个安装包（apps/mac/release/bundle-core.mjs、apps/win/release.mjs）共用的：依赖里带什么不带什么、我们自己的文件有哪些、许可证怎么汇总。
/* global Buffer, URL, console */
import { closeSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
export const store = join(root, 'node_modules/.pnpm');
const kit = join(root, 'apps/mac/release');
export const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

// GPL 的不随包：baileys 要用 GPL-3.0 的 libsignal。没有它 core 照常起，只是没有 WhatsApp（start.ts）。只经它进来的依赖也就进不来。
export const LEFT_OUT = new Set(['baileys']);
// 双许可里写着 GPL、但可以选另一份的，核过一个加一个。
const CHOSEN = { 'node-forge': 'BSD-3-Clause' };
// 元用不到、又带着 GPL 家东西的：codex 的语音通话组件（LGPL 的 GLib 和 GStreamer），pi 的示例（里面有编好的 Doom，源码是 GPL-2.0）。
const DROPPED = [/^@earendil-works\/pi-coding-agent\/examples$/, /^@openai\/codex(-[\w-]+)?\/vendor\/[^/]+\/codex-resources\/voice$/, /^better-sqlite3\/(build|deps|src|binding\.gyp)$/, /^(@[^/]+\/)?[^/]+\/(test|tests|__tests__)$/];

export function checkInstalled() {
  if (readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8') !== readFileSync(join(store, 'lock.yaml'), 'utf8')) {
    throw new Error('node_modules 和 pnpm-lock.yaml 对不上，先在仓库根目录运行 pnpm install');
  }
}

export const within = (real) => { const [key] = real.slice(store.length + 1).split(sep); return { key, name: relative(join(store, key, 'node_modules'), real) }; };
/** 一个包运行时要的别的包；可选的、同伴的也算，装没装由调用方看。 */
export const wantedBy = (pkg) => Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).filter(n => !n.startsWith('@types/') && !LEFT_OUT.has(n));
/** 从一个工作区包出发的生产闭包：真实目录 → 它引用的 [名字, 真实目录]。 */
export function closure(workspace) {
  const found = new Map();
  const link = (dir, name) => join(dir, 'node_modules', name);
  const visit = (real) => {
    if (found.has(real)) return;
    const { key, name } = within(real);
    // 可选的、别的平台的、没装的同伴依赖，pnpm 不建链接，跳过就是。
    const uses = wantedBy(read(join(real, 'package.json'))).filter(n => n !== name && existsSync(link(join(store, key), n)))
      .map(n => [n, realpathSync(link(join(store, key), n))]);
    found.set(real, uses);
    for (const [, next] of uses) visit(next);
  };
  const top = Object.keys(read(join(workspace, 'package.json')).dependencies).filter(n => !n.startsWith('@yuan/') && !LEFT_OUT.has(n))
    .map(n => [n, realpathSync(link(workspace, n))]);
  for (const [, real] of top) visit(real);
  return { top, found };
}

const MACHO = 0xfeedfacf, CPU = { 'darwin-arm64': 0x0100000c, 'darwin-x64': 0x01000007 };
/** 这个文件是给哪种机器的程序或动态库：看文件头，不猜名字。不是程序回 null。 */
export function madeFor(file) {
  const fd = openSync(file, 'r'), head = Buffer.alloc(4096);
  const size = readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  if (head.toString('latin1', 0, 4) === '\x7fELF') return 'linux';
  if (head.toString('latin1', 0, 2) === 'MZ') {
    const pe = head.readUInt32LE(0x3c);
    return pe + 6 <= size && head.toString('latin1', pe, pe + 4) === 'PE\0\0' && head.readUInt16LE(pe + 4) === 0x8664 ? 'win32-x64' : 'win32-别的';
  }
  if (head.readUInt32LE(0) !== MACHO) return null;
  return Object.keys(CPU).find(k => CPU[k] === head.readUInt32LE(4)) ?? 'darwin-别的';
}
/** 依赖包里的源码映射、类型声明和 TS 源码，运行时都用不上（Node 也不剥 node_modules 里的类型）。 */
const idle = (name) => /\.(map|[cm]?ts|tsx)$/.test(name);

/** 拷一个依赖包，去掉用不上的和别的平台的程序。path 是它在依赖里的名字。 */
export function copyPackage(from, to, path, target) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const at = `${path}/${entry.name}`, source = join(from, entry.name);
    if (DROPPED.some(rule => rule.test(at)) || entry.name === '.bin' || entry.name === '.DS_Store') continue;
    if (entry.isDirectory()) copyPackage(source, join(to, entry.name), at, target);
    else if (entry.isSymbolicLink()) throw new Error(`没想到依赖包里有符号链接：${source}`);
    else if (!idle(entry.name) && [null, target].includes(madeFor(source))) copyFileSync(source, join(to, entry.name), constants.COPYFILE_FICLONE);
  }
}

const OURS = ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'config.example', 'apps/chrome',
  ...['package.json', 'bin', 'src', 'migrations', 'prompts', 'skills', 'templates'].map(n => `apps/core/${n}`)];
/** 我们自己的文件，照仓库的位置放。more 是这个平台另外要的。 */
export function copyOurs(dest, more) {
  for (const path of [...OURS, ...more]) cpSync(join(root, path), join(dest, path), { recursive: true, filter: (f) => !f.endsWith('.DS_Store') });
  // 装好的应用没有源码仓库，「修元自己」换成说清这一点的那份。
  copyFileSync(join(kit, '修元自己/SKILL.md'), join(dest, 'apps/core/skills/修元自己/SKILL.md'));
}

/** 包里名字对得上的文件的原文；对上的是目录（LICENSES/）就读里面每一份。 */
const originals = (dir, name) => readdirSync(dir).filter(n => name.test(n) && !/\.([cm]?js|json|html)$/.test(n)).sort()
  .flatMap(n => statSync(join(dir, n)).isDirectory() ? originals(join(dir, n), /./) : [readFileSync(join(dir, n), 'utf8').trim()]);

/** 把这些目录里每个依赖的许可证原文汇成一份写到 summary；有 GPL 的就抛。count 是依赖个数，note 是开头那句「Node.js 的在哪」。 */
export function writeLicenses({ modules, count, summary, note }) {
  // 包里每个 package.json 都看（有的包里还裹着别的包），加上编进看板的那些。
  const licenses = [];
  const add = (file) => {
    const { name, version, license, licenses: old, author } = read(file);
    if (name && version) licenses.push({ name, version, dir: dirname(file), author: author?.name ?? author, license: String(license?.type ?? license ?? old?.map?.(l => l.type).join(' OR ') ?? '没写') });
  };
  (function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) scan(join(dir, entry.name));
      else if (entry.name === 'package.json') add(join(dir, entry.name));
    }
  })(modules);
  for (const real of closure(join(root, 'apps/web')).found.keys()) add(join(real, 'package.json'));

  const plain = /^\(?(MIT|ISC|0BSD|BSD(-\d-Clause)?|Apache-2\.0)( (OR|AND) (MIT|ISC|0BSD|BSD(-\d-Clause)?|Apache-2\.0))*\)?$/;
  const odd = new Map(licenses.filter(l => !plain.test(l.license)).map(l => [`${l.name}@${l.version}`, l]));
  console.log(`依赖 ${count} 个；不是 MIT/ISC/BSD/Apache-2.0/0BSD 的：`);
  for (const [id, l] of [...odd].sort()) console.log(`  ${id}  ${l.license}${CHOSEN[l.name] ? `（按 ${CHOSEN[l.name]} 用）` : ''}`);
  const gpl = [...odd].filter(([, l]) => /GPL/i.test(l.license) && !CHOSEN[l.name]);
  if (gpl.length) throw new Error(`包里有 GPL 的依赖，不能发：${gpl.map(([id, l]) => `${id}（${l.license}）`).join('、')}`);

  // 没带原文的，按它写的许可名补标准全文；这三种以外的要人去找原文，不替它编。
  const standard = Object.fromEntries(['MIT', 'ISC', 'Apache-2.0'].map(n => [n, readFileSync(join(kit, `licenses/${n}.txt`), 'utf8')]));
  const texts = new Map(), filled = new Set();
  for (const l of licenses) {
    const id = `${l.name} ${l.version}（${l.license}）`;
    const own = originals(l.dir, /^(licen[cs]e|copying|unlicense)([-.]|$)/i);
    if (!own.length) {
      if (!standard[l.license]) throw new Error(`${id} 没带许可证原文，也没有标准文本可补`);
      const owner = l.author ? `Copyright (c) ${l.author}` : 'package.json 没写作者';
      // Apache 的正文里没有版权行，写在前面。
      const body = standard[l.license].includes('{copyright}') ? standard[l.license].replace('{copyright}', owner) : `${owner}\n\n${standard[l.license]}`;
      own.push(`（包里没带许可证原文，这是按许可名补的标准文本，版权行取自 package.json 的 author）\n\n${body.trim()}`);
      filled.add(id);
    }
    const text = [...own, ...originals(l.dir, /^(notice|licenses$|third-?party)/i)].join('\n\n');
    texts.set(text, (texts.get(text) ?? new Set()).add(id));
  }
  writeFileSync(summary, ['元随包带的第三方软件和它们的许可证。原文一样的合在一起，上面是用它的包。', note,
    ...[...texts].map(([text, ids]) => `${'='.repeat(80)}\n${[...ids].sort().join('\n')}\n${'-'.repeat(80)}\n${text}`)].join('\n\n') + '\n');
  console.log(`许可证汇总：${new Set(licenses.map(l => `${l.name}@${l.version}`)).size} 个包，其中 ${filled.size} 个没带原文、补了标准文本`);
}
