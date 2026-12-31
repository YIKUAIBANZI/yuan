// 把看板的 tokens.css 变成壳要编进去的 Swift 常量，build.sh 编译前跑。用法：node tokens.mjs <tokens.css> <输出.swift>
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const [from, to] = process.argv.slice(2);
const css = readFileSync(from, 'utf8');
const page = readFileSync(new URL('./splash.html', import.meta.url), 'utf8');
// 只编入开屏用到的颜色，避免把整份看板样式再打包一次；只看第一块，后面是主人另挑的颜色，开屏不跟。
const colors = css.slice(0, css.indexOf('\n}')).split('\n').filter(line => /^\s*--(?:page|sans|ease|ink-2|look-ink|look-sky|look-screen|look-w-l|splash-dim|splash-halo):/.test(line));
const splash = page.replace('/* tokens */', colors.join('\n'));

// 离线页随导航销毁。只把同一只头像带进看板，不复制样片里的模拟看板。
const actor = page.match(/<svg [\s\S]*?<\/svg>/)[0].replace('data-face="sleep"', 'data-face="wink"');
const handoff = readFileSync(new URL('./splash-handoff.js', import.meta.url), 'utf8')
  .replace("'__ACTOR__'", () => JSON.stringify(actor));

function value(name, pattern) {
  const found = css.match(new RegExp(`^\\s*--${name}:\\s*${pattern};`, 'm'));
  if (!found) throw new Error(`tokens.css 里的 --${name} 不见了，或者写法变了`);
  return found.slice(1);
}
const HEX = '#([0-9A-Fa-f]{6})';
const color = (name) => value(name, `light-dark\\(${HEX},\\s*${HEX}\\)`).map((v) => `0x${v.toUpperCase()}`);
const [pageLight, pageDark] = color('page');
const [bubbleMeLight] = color('bubble-me');
const [headHeight] = value('h-head', '(\\d+)px');

writeFileSync(to, `// build.sh 从 tokens.css 和 splash.html 生成，别手改。
let tokenPageLight: UInt32 = ${pageLight}
let tokenPageDark: UInt32 = ${pageDark}
let tokenBubbleMeLight: UInt32 = ${bubbleMeLight}
let tokenHeadHeight: Double = ${headHeight}
// 离线页整份带上：core 没起时拿不到看板的样式表。
let tokensCSS = #"""
${css}
"""#
let splashHTML = #"""
${splash}
"""#
let splashHandoff = #"""
${handoff}
"""#
`);
