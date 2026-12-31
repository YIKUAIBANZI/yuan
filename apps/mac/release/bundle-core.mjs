// 把跑 core 要的东西拷成一份仓库布局的目录：源码、看板以外的资源、apps/core 的生产依赖。只从现有 node_modules 挑，不联网。
// 另外把这些依赖的许可证原文汇成一份随包。带什么不带什么在 scripts/release/bundle.mjs，和 Windows 的安装包共用。
// 用法：node bundle-core.mjs <目标目录> <arch> <许可证汇总写到哪>
/* global process */
import { lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { checkInstalled, closure, copyOurs, copyPackage, root, within, writeLicenses } from '../../../scripts/release/bundle.mjs';

const [dest, arch, summary] = [resolve(process.argv[2]), process.argv[3], resolve(process.argv[4])];
const place = (from, to) => { mkdirSync(dirname(from), { recursive: true }); symlinkSync(relative(dirname(from), to), from); };

checkInstalled();
const { top, found } = closure(join(root, 'apps/core'));
const moved = (real) => join(dest, relative(root, real));
for (const [real, uses] of found) {
  const { key, name } = within(real);
  copyPackage(real, moved(real), name, `darwin-${arch}`);
  for (const [n, target] of uses) place(join(dest, 'node_modules/.pnpm', key, 'node_modules', n), moved(target));
}
for (const [n, real] of top) place(join(dest, 'apps/core/node_modules', n), moved(real));
place(join(dest, 'apps/core/node_modules/@yuan/shared'), join(dest, 'packages/shared'));

copyOurs(dest, ['ops/launchd', 'packages/shared/package.json', 'packages/shared/src']);
writeLicenses({ modules: join(dest, 'node_modules/.pnpm'), count: found.size, summary,
  note: 'Node.js 的在 core/runtime/LICENSE；元自己对几个依赖的说明在 core/THIRD_PARTY_NOTICES.md。' });

// 包会被拖到别处，也不能去读这份仓库：链接必须是相对的，落在包里。
(function check(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, entry.name);
    if (entry.isDirectory()) check(at);
    else if (lstatSync(at).isSymbolicLink() && !realpathSync(at).startsWith(realpathSync(dest) + sep)) throw new Error(`链接指到包外面了：${at}`);
  }
})(dest);
