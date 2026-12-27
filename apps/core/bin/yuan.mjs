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
// 编译缓存：start 要加载的模块多，第二次起少编译一遍（量过约快 25%）。
const { enableCompileCache } = await import('node:module');
enableCompileCache?.();
await import('../src/cli.ts');
