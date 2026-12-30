// Mac 壳的颜色从看板的 tokens.css 生成：改了令牌壳跟着变，认不出就让打包停下。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it } from 'vitest';

const at = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-mac-tokens-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const generate = (css: string) => {
  const from = join(dir, 'tokens.css'); const to = join(dir, 'Tokens.swift');
  writeFileSync(from, css);
  execFileSync(process.execPath, [at('apps/mac/tokens.mjs'), from, to], { stdio: 'pipe' });
  return readFileSync(to, 'utf8');
};

it('壳的常量和离线页样式来自当前的 tokens.css', () => {
  const css = readFileSync(at('apps/web/src/styles/tokens.css'), 'utf8');
  const changed = css.replace(/--page: light-dark\([^)]*\)/, '--page: light-dark(#010203, #0a0b0c)').replace(/--h-head: \d+px/, '--h-head: 61px');
  const swift = generate(changed);
  expect(swift).toContain('let tokenPageLight: UInt32 = 0x010203');
  expect(swift).toContain('let tokenPageDark: UInt32 = 0x0A0B0C');
  expect(swift).toContain('let tokenHeadHeight: Double = 61');
  expect(swift).toMatch(/let tokenBubbleMeLight: UInt32 = 0x[0-9A-F]{6}\n/);
  expect(swift).toContain(changed);
  // 壳里不再手抄色值：剩下的两个紫看板没有。
  const shell = readFileSync(at('apps/mac/Yuan.swift'), 'utf8');
  expect(shell.match(/#[0-9A-Fa-f]{6}\b|0x[0-9A-Fa-f]{6}\b|rgba\(/g)).toEqual(['0x5C62D6', '0x6066DC']);
  expect(() => generate(css.replaceAll('--page:', '--paper:'))).toThrow('--page');
});

it('Mac 壳离线就能播 wink，重试不重画，起不来仍能复制启动命令', () => {
  const swift = generate(readFileSync(at('apps/web/src/styles/tokens.css'), 'utf8'));
  const splash = swift.match(/let splashHTML = #"""([\s\S]*?)"""#/)?.[1];
  expect(splash).toBeDefined();
  expect(splash).toContain('--page: light-dark(');
  expect(splash).toContain('--look-sky:');
  expect(splash).toContain('data-tint="sky"');
  expect(splash).toContain('data-face="sleep"');
  expect(splash).toContain('data-p="shade"');
  expect(splash).not.toMatch(/PRESET_MS|replayBtn|tuneDrawer/);
  expect(splash).toMatch(/wink/i);
  expect(splash).toMatch(/@keyframes|\.animate\(|requestAnimationFrame\(/);
  expect(splash).toContain('prefers-reduced-motion');
  expect(splash).not.toMatch(/@import|(?:src|href)\s*=\s*["'](?!#|data:)|url\(\s*["']?(?!["'#]|data:)|fetch\(/i);

  const shell = readFileSync(at('apps/mac/Yuan.swift'), 'utf8');
  const offline = shell.slice(shell.indexOf('func showOffline')).split('\n  }')[0];
  expect(offline).toMatch(/offlineStarting != starting else \{ return \}[\s\S]*if starting \{/);
  expect(offline).toMatch(/if starting \{\s*web\.loadHTMLString\(splashHTML, baseURL: nil\)\s*return/);
  expect(offline).not.toContain('<h1>元在启动</h1>');
  expect(shell).toContain('webView.evaluateJavaScript(splashHandoff)');
  expect(offline).toContain('元没在运行');
  expect(offline).toContain('messageHandlers.copy.postMessage');
});

it('就绪时 wink 飞到实际顶栏位置，动画结束就移除，减弱动态时跳过飞行', () => {
  const swift = generate(readFileSync(at('apps/web/src/styles/tokens.css'), 'utf8'));
  const script = swift.match(/let splashHandoff = #"""([\s\S]*?)"""#/)?.[1] ?? '';
  const flights: { transform?: string }[][] = [];
  const flight = { onfinish: () => {} };
  const actor = {
    querySelector: () => ({ animate() {} }),
    innerHTML: '', style: {}, removed: false, remove() { this.removed = true; },
    animate(frames: { transform?: string }[]) { flights.push(frames); return flight; },
  };
  const target = { getBoundingClientRect: () => ({ left: 572, top: 8, width: 56, height: 56 }), animate() {} };
  const document = { createElement: () => actor, querySelector: () => target, body: { append() {} } };
  const play = (matches: boolean) => runInNewContext(script, { document, performance, innerWidth: 1000, innerHeight: 700, matchMedia: () => ({ matches }) });
  play(true);
  expect(flights).toHaveLength(0);
  play(false);
  expect(actor.innerHTML).toContain('data-face="wink"');
  expect(flights[0]?.at(-1)?.transform).toContain('translate(100px, -295px) scale(0.5)');
  flight.onfinish();
  expect(actor.removed).toBe(true);
});

it('开屏先亮屏再睁眼，连戳三下转圈眼，等满两秒半才出提示', () => {
  const swift = generate(readFileSync(at('apps/web/src/styles/tokens.css'), 'utf8'));
  const script = swift.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  const timers = new Map<number, () => void>();
  let frame: (time: number) => void = () => {};
  let poke = () => {};
  let dim = true;
  const hint = { textContent: '', classList: { add() {} } };
  const svg = {
    dataset: { face: 'sleep' }, querySelector: () => ({ setAttribute() {} }), querySelectorAll: () => [],
    closest: () => ({ addEventListener: (_event: string, fn: () => void) => { poke = fn; } }),
    removeAttribute: (name: string) => { if (name === 'data-screen-dim') dim = false; },
  };
  runInNewContext(script, {
    document: { querySelector: (name: string) => name === 'svg' ? svg : hint },
    window: { addEventListener() {} }, matchMedia: () => ({ matches: false, addEventListener() {} }),
    performance: { now: () => 0 }, setTimeout: (fn: () => void, ms: number) => timers.set(ms, fn),
    requestAnimationFrame: (fn: typeof frame) => { frame = fn; }, cancelAnimationFrame() {},
  });
  timers.get(300)?.();
  frame(320);
  expect(dim).toBe(true);
  timers.get(500)?.();
  expect(dim).toBe(false);
  expect(svg.dataset.face).toBe('sleep');
  timers.get(600)?.();
  frame(620);
  expect(svg.dataset.face).toBe('idle');
  poke(); poke(); poke();
  frame(660);
  expect(svg.dataset.face).toBe('dizzy');
  expect(hint.textContent).toBe('');
  timers.get(2500)?.();
  expect(hint.textContent).toBe('这次久一点，马上好…');
});
