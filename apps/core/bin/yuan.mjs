#!/usr/bin/env node
/* global process */
var REQUIRED = [22, 19, 0];
var current = process.versions.node.split('.').map(function (n) {
  return Number(n);
});
var tooOld = false;
for (var i = 0; i < 3; i++) {
  var c = current[i] || 0;
  if (c !== REQUIRED[i]) {
    tooOld = c < REQUIRED[i];
    break;
  }
}
if (tooOld) {
  process.stderr.write(
    '元 YUAN 需要 Node.js ' + REQUIRED.join('.') + ' 或更高版本。\n' +
      '当前版本：' + process.versions.node + '\n' +
      '请升级 Node.js 后重试。\n',
  );
  process.exit(1);
}
const { enableCompileCache } = await import('node:module');
const { parseArgs } = await import('node:util');
const { values, positionals } = parseArgs({ options: { 'data-dir': { type: 'string' } }, strict: false, allowPositionals: true });
let cacheDir;
// restart 没开自启时就在本进程前台起 core，和 start 一样算。
if (positionals[0] === 'start' || positionals[0] === 'restart') {
  const { existsSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const { setFlagsFromString } = await import('node:v8');
  // V8 年轻代启动时会涨到 44 MiB 且不还。压住它，空闲 RSS 214→171 MiB，热请求没变慢（Node 25.8.1 实测）。
  setFlagsFromString('--semi-space-growth-factor=1');
  // 默认位置在系统临时目录，macOS 每天清掉 3 天没碰的文件，元几天才重启一次，每次都是冷的。
  // 不用 src/paths.ts 算目录：缓存还没开就加载 TS，会把类型剥离器装进来，又慢又占内存。
  // --data-dir 没给值时这里是 true，留给 cli.ts 报错。
  const flag = values['data-dir'];
  const run = join((flag !== true && flag) || process.env.YUAN_DATA_DIR || join(process.env.HOME || homedir(), 'yuan-data'), 'run');
  if (existsSync(run)) cacheDir = join(run, 'compile-cache');
}
// 编译缓存：起 core 要加载的模块多，第二次起少编译一遍（量过约快 25%）。
enableCompileCache?.(cacheDir);
await import('../src/cli.ts');
