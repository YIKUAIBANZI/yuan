// 提交前检查：类型、lint、和暂存里改到的测试文件。要半分钟内跑完，全量单测和端到端交给 CI。
// 查的是暂存的内容（导到临时目录里），不碰工作区：别人没提交的半截代码不会让它红，它也不会动那些改动。
// 急着提交用 git commit --no-verify。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import process from 'node:process';

/* global console */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const root = realpathSync(git('rev-parse', '--show-toplevel').trim());
process.chdir(root);
const staged = git('diff', '--cached', '--name-only', '--diff-filter=ACMRD', '-z').split('\0').filter(Boolean);
// 只改文档没什么可查的。
if (staged.every((file) => file.endsWith('.md') || file.startsWith('docs/'))) process.exit(0);

const tree = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-check-')));
const children = new Set();
const clean = () => rmSync(tree, { recursive: true, force: true });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  for (const child of children) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已经退了。 */ }
  clean(); process.exit(130);
});

// 钩子里带着 GIT_INDEX_FILE 这类变量：传给测试的话，测试里起的 git 会打到这个仓库上。
const gitVars = new Set(git('rev-parse', '--local-env-vars').split('\n'));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !gitVars.has(name)));

/** 依赖不重装，逐个链过去。工作区自己的包要链到导出的那份，否则读到的是没暂存的代码。 */
function linkModules(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name); const target = join(to, name);
    if (name.startsWith('@') && !lstatSync(source).isSymbolicLink()) { linkModules(source, target); continue; }
    if (name.startsWith('.') && name !== '.bin' && name !== '.pnpm') continue;
    const real = existsSync(source) ? realpathSync(source) : source;
    const own = real.startsWith(root + sep) && !relative(root, real).split(sep).includes('node_modules');
    symlinkSync(own ? join(tree, relative(root, real)) : real, target);
  }
}

/** 跑一步，输出攒着，失败才打出来。 */
function run(label, dir, script, args) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(tree, 'node_modules', script), ...args], { cwd: join(tree, dir), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => {
      children.delete(child);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (code === 0) console.log(`  过  ${label}（${seconds}s）`);
      else console.log(`  红  ${label}（${seconds}s）\n${out.replaceAll(tree + sep, '')}`);
      resolve(code === 0);
    });
  });
}

let ok;
try {
  git('checkout-index', '--all', `--prefix=${tree}${sep}`);
  const projects = ['.', ...['apps', 'packages'].flatMap((group) => existsSync(join(tree, group)) ? readdirSync(join(tree, group)).map((name) => `${group}/${name}`) : [])];
  for (const project of projects) if (existsSync(join(root, project, 'node_modules')) && existsSync(join(tree, project))) linkModules(join(root, project, 'node_modules'), join(tree, project, 'node_modules'));

  const present = staged.filter((file) => existsSync(join(tree, file)));
  const lintable = present.filter((file) => /\.(ts|tsx|mts|js|mjs|cjs|jsx)$/.test(file));
  const checks = projects.filter((p) => p !== '.' && existsSync(join(tree, p, 'tsconfig.json')))
    .map((p) => run(`类型 ${p}`, p, 'typescript/bin/tsc', ['--noEmit', '-p', '.']));
  // --no-warn-ignored：暂存的文件在 lint 忽略名单里时不算问题。
  if (lintable.length) checks.push(run('lint', '.', 'eslint/bin/eslint.js', ['--no-warn-ignored', ...lintable]));
  // 和 vitest.config.ts 的 include 一致。
  const tests = present.filter((file) => /^(apps|packages)\/[^/]+\/test\/.*\.test\.ts$/.test(file));
  if (tests.length) {
    // 有些测试读自己所在仓库的 HEAD：给导出的这份建一个一次性的仓库。
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=check', '-c', 'user.email=check@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'staged']])
      execFileSync('git', args, { cwd: tree, env });
    // 机器忙时个别用例会随机红（超时、抢先读结果）：红的重跑一次，两次都红才拦。
    checks.push(run('改到的测试', '.', 'vitest/vitest.mjs', ['run', '--retry=1', ...tests]));
  }
  ok = (await Promise.all(checks)).every(Boolean);
} finally { clean(); }
if (!ok) console.log('提交已拦下。确实要先提交：git commit --no-verify');
process.exit(ok ? 0 : 1);
