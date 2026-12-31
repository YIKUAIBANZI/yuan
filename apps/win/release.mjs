// 在 Mac 上打一份能发给 Windows 10/11 x64 的元：自己带 Node、Python、core、看板，对方只要有 Git for Windows。
//   node apps/win/release.mjs --node <nodejs.org win-x64 包解开的目录> --python <python.org embeddable x64 包解开的目录>
//   加 --local-test：Node 目录里只有一个 node.exe、不给 Python 也行，出的包名带「本机测试」，不能发给别人
// 出 apps/win/build/yuan-<版本>-windows-x64.zip，里面是 安装.cmd、install.ps1 和真正的程序 yuan.zip。
// 程序再套一层 zip：直接摊开的话，主人在资源管理器里解压几千个文件很慢，还会撞上 260 字符的路径上限。
/* global Buffer, URL, console, process */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkInstalled, copyOurs, copyPackage, madeFor, read, root, wantedBy, writeLicenses } from '../../scripts/release/bundle.mjs';

const TARGET = 'win32-x64';
const here = fileURLToPath(new URL('.', import.meta.url));
const { values: options } = parseArgs({ options: { node: { type: 'string' }, python: { type: 'string' }, 'local-test': { type: 'boolean' } } });
const localTest = options['local-test'] ?? false;
const die = (text) => { console.error(text); process.exit(1); };
const run = (command, args, more) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...more });

if (!options.node) die('用 --node 指 nodejs.org 上 win-x64 那个 zip 解开的目录');
const nodeDir = resolve(options.node), node = join(nodeDir, 'node.exe');
if (!existsSync(node) || madeFor(node) !== TARGET) die(`${node} 不是 x64 的 Windows 程序`);
// 在 Mac 上跑不了它，版本从文件里认：发布地址写死在程序里。
const nodeVersion = /nodejs\.org\/download\/release\/v(\d+\.\d+\.\d+)\//.exec(readFileSync(node, 'latin1'))?.[1];
const [major, minor] = (nodeVersion ?? die('认不出这个 node.exe 是哪一版')).split('.').map(Number);
if (major < 22 || (major === 22 && minor < 19)) die(`Node 要 22.19 以上，这个是 ${nodeVersion}`);
if (!existsSync(join(nodeDir, 'LICENSE')) && !localTest) die('Node 的 LICENSE 要一起发：--node 指官方包解开后的整个目录');
const python = options.python && resolve(options.python);
if (!python && !localTest) die('用 --python 指 python.org 上 embeddable x64 那个 zip 解开的目录：「忘掉」改写记忆历史要用它');
if (python && (madeFor(join(python, 'python.exe')) !== TARGET || !existsSync(join(python, 'LICENSE.txt')))) die(`${python} 里要有 x64 的 python.exe 和 LICENSE.txt`);
checkInstalled();

const { version } = read(join(root, 'package.json'));
const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'yuan-release-'));
const app = join(tmp, 'app');
mkdirSync(join(app, 'tools'), { recursive: true });
/** .cmd 和 .ps1 要 CRLF；PowerShell 5.1 读文件没有 BOM 就按本地代码页，中文会乱。仓库里的 install.ps1 不能带：带了 irm | iex 跑不了。 */
function script(name, to) {
  const text = readFileSync(join(here, name), 'utf8');
  writeFileSync(to, /\.(cmd|ps1)$/.test(name) ? `${name.endsWith('.ps1') ? '\ufeff' : ''}${text.replaceAll('\n', '\r\n')}` : text);
}

console.log('依赖');
const deps = join(tmp, 'deps');
for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', ...run('git', ['ls-files', 'apps/*/package.json', 'packages/*/package.json'], { cwd: root }).trim().split('\n')]) {
  mkdirSync(dirname(join(deps, path)), { recursive: true });
  copyFileSync(join(root, path), join(deps, path));
}
// 摊平成真目录：普通用户建不了符号链接，pnpm 自己那种布局的路径又太长。
run('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--filter', '@yuan/core', '--os', 'win32', '--cpu', 'x64', '--config.node-linker=hoisted'], { cwd: deps, stdio: ['ignore', 'ignore', 'inherit'] });
const used = new Set();
/** 照 Node 的找法往上一层层看 node_modules；没装的（可选的、别的平台的）跳过。 */
function visit(from, name) {
  for (let dir = from; dir.startsWith(deps); dir = dirname(dir)) {
    const at = join(dir, 'node_modules', name);
    if (!existsSync(join(at, 'package.json'))) continue;
    if (!used.has(at)) { used.add(at); for (const next of wantedBy(read(join(at, 'package.json')))) visit(at, next); }
    return;
  }
}
for (const name of wantedBy(read(join(root, 'apps/core/package.json')))) if (!name.startsWith('@yuan/')) visit(join(deps, 'apps/core'), name);
// 套在别的包里面的，跟着外面那个一起拷了。
for (const from of used) if (![...used].some(outer => from.startsWith(`${outer}/`))) copyPackage(from, join(app, relative(deps, from)), from.split('/node_modules/').at(-1), TARGET);

// Node 不剥 node_modules 里的类型，这里又没有符号链接可以指到外面，所以 @yuan/shared 先剥成 JS。
const shared = join(app, 'node_modules/@yuan/shared');
mkdirSync(join(shared, 'src'), { recursive: true });
for (const name of readdirSync(join(root, 'packages/shared/src'))) {
  const code = stripTypeScriptTypes(readFileSync(join(root, 'packages/shared/src', name), 'utf8'));
  writeFileSync(join(shared, 'src', name.replace(/\.ts$/, '.js')), code.replaceAll(/(from '\.\/[\w-]+)\.ts'/g, "$1.js'"));
}
writeFileSync(join(shared, 'package.json'), readFileSync(join(root, 'packages/shared/package.json'), 'utf8').replaceAll(".ts\"", '.js"'));
copyOurs(app, []);

console.log('看板');
// 构建写到暂存目录：仓库里的 apps/web/dist 是正在跑的元给主人看的那份。
run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', join(app, 'apps/web/dist'), '--emptyOutDir', '--logLevel', 'error'], { cwd: join(root, 'apps/web') });

console.log('运行时和工具');
mkdirSync(join(app, 'runtime'));
copyFileSync(node, join(app, 'runtime/node.exe'));
if (existsSync(join(nodeDir, 'LICENSE'))) copyFileSync(join(nodeDir, 'LICENSE'), join(app, 'runtime/LICENSE'));
// 「忘掉」要用 rg，Windows 上没有；codex 的包里正好带着一个（ripgrep，Unlicense 或 MIT）。
const vendor = join(app, 'node_modules/@openai/codex-win32-x64/vendor');
copyFileSync(join(vendor, readdirSync(vendor)[0], 'codex-path/rg.exe'), join(app, 'tools/rg.exe'));
if (python) {
  cpSync(python, join(app, 'runtime/python'), { recursive: true });
  // 「忘掉」改写记忆仓库的历史靠它：一个 Python 文件（MIT）。
  const filter = run('which', ['git-filter-repo']).trim();
  copyFileSync(realpathSync(filter), join(app, 'tools/git-filter-repo.py'));
  for (const name of ['git-filter-repo', 'git-filter-repo.cmd']) script(`tools/${name}`, join(app, 'tools', name));
}
mkdirSync(join(app, 'bin'));
script('yuan.cmd', join(app, 'yuan.cmd'));
script('bin/yuan.cmd', join(app, 'bin/yuan.cmd'));
script('uninstall.ps1', join(app, 'uninstall.ps1'));
writeIcon(join(app, 'yuan.ico'));
writeLicenses({ modules: join(app, 'node_modules'), count: used.size, summary: join(app, '第三方许可证.txt'),
  note: `Node.js 的在 runtime/LICENSE，Python 的在 runtime/python/LICENSE.txt；元自己对几个依赖的说明在 THIRD_PARTY_NOTICES.md。` });
checkPaths();

console.log('压缩');
const name = `yuan-${version}-windows-x64${localTest ? '-本机测试' : ''}.zip`, out = join(here, 'build', name), box = join(tmp, 'box');
mkdirSync(join(here, 'build'), { recursive: true });
mkdirSync(box);
zip(join(box, 'yuan.zip'), app, 9);
script('install.ps1', join(box, 'install.ps1'));
script('安装.cmd', join(box, '安装.cmd'));
zip(out, box, 0);
rmSync(tmp, { recursive: true });
console.log(`${out}\n  Node ${nodeVersion}，${(statSync(out).size / 1e6).toFixed(0)} MB，sha256 ${createHash('sha256').update(readFileSync(out)).digest('hex')}`);
if (localTest) console.log('只能拿来试，不能发给别人：Node 或 Python 不是官方包里的');

/** 系统自带的 tar 会给中文文件名打上 UTF-8 标记，zip 和 ditto 不会，Windows 解出来是乱码。 */
function zip(to, dir, level) {
  run('/usr/bin/tar', ['--format', 'zip', '--options', `zip:compression-level=${level}`, '--no-mac-metadata', '--no-xattrs', '-cf', to, '-C', dir, ...readdirSync(dir)], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
}
/** ICO 里直接放 PNG，Vista 起都认。 */
function writeIcon(to) {
  const images = [16, 20, 24, 32, 40, 48, 64, 128, 256].map((size) => {
    const png = join(tmp, `icon-${size}.png`);
    run('/usr/bin/sips', ['-z', String(size), String(size), join(root, 'apps/mac/icon.png'), '--out', png]);
    return { size, png: readFileSync(png) };
  });
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  for (const [i, { size, png }] of images.entries()) {
    const at = 6 + 16 * i;
    head[at] = head[at + 1] = size % 256; // 256 写成 0
    head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(png.length, at + 8); head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  }
  writeFileSync(to, Buffer.concat([head, ...images.map((image) => image.png)]));
}
/** Windows 上默认文件最长 259 个字符、目录 247 个。用户名最长 20 个，装的时候先解到 Yuan.new。 */
function checkPaths() {
  const base = `C:\\Users\\${'x'.repeat(20)}\\AppData\\Local\\Programs\\Yuan.new\\`.length;
  const all = readdirSync(app, { recursive: true, withFileTypes: true }).map((entry) => ({ path: relative(app, join(entry.parentPath, entry.name)), dir: entry.isDirectory(), link: entry.isSymbolicLink() }));
  const link = all.find((entry) => entry.link);
  if (link) throw new Error(`包里有符号链接，普通用户解不开：${link.path}`);
  const longest = all.reduce((a, b) => (b.path.length > a.path.length ? b : a));
  console.log(`${all.filter((entry) => !entry.dir).length} 个文件，最长的相对路径 ${longest.path.length} 个字符，装好最长 ${base + longest.path.length}：${longest.path}`);
  const over = all.filter((entry) => base + entry.path.length > (entry.dir ? 247 : 259));
  if (over.length) throw new Error(`路径太长，Windows 上解不开：\n${over.map((entry) => entry.path).join('\n')}`);
}
