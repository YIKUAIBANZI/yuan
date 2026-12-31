import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { product } from './kit.ts';
import { compile, cut, source } from './swift-rig.ts';

const run = promisify(execFile);
const VERBS = ['tree', 'press', 'set'] as const;
// 系统会话字典的几种样子：没有字典、没这个键、锁着、没锁。
const SESSIONS = ['none', 'missing', 'locked', 'unlocked'] as const;

describe.skipIf(process.platform !== 'darwin')('电脑操控读界面元素', () => {
  let bin: string;
  beforeAll(async () => {
    const main = source('apps/core/src/computer/main.swift');
    const locked = cut(main, 'func locked() -> Bool', '\n') + '\n';
    const branch = cut(main, 'if ["tree", "press", "set"].contains(verb) {', '  func unchanged() -> Bool {');
    // 系统调用全换成替身，屏幕锁没锁由参数说了算；判断和报错的话是源码原样。
    bin = await compile(`
import Foundation
let args = CommandLine.arguments
let verb = args[1], session = args[2], hasElement = args[3] == "1"
func CGSessionCopyCurrentDictionary() -> CFDictionary? {
  if session == "none" { return nil }
  return (session == "missing" ? [:] : ["CGSSessionScreenIsLocked": session == "locked"]) as CFDictionary
}
func fail(_ message: String) -> Never { print(message); exit(1) }
func json(_ value: Any) { print("json") }
struct App {}
let running: App? = App(), bundle = "com.example.app"
func needInput() {}
func wakeFully(_ app: App, _ bundle: String) {}
func window(_ app: App, _ id: String) -> (id: Int, frame: Int)? { (1, 0) }
func windowOf(_ target: String) -> String { "" }
func filePanel(_ app: App, _ win: (id: Int, frame: Int)) -> [String: Any]? { nil }
func keepFront(_ bundle: String, window: Int) {}
func identity(_ app: App, _ w: (id: Int, frame: Int)) -> String { "t" }
func drift(_ app: App, _ target: String) -> String? { nil }
func axWindow(_ app: App, _ win: (id: Int, frame: Int)) -> Int? { hasElement ? 1 : nil }
${locked}
${branch}
  print("went on")
}
`);
  }, 180_000);

  it('拿不到窗口元素时，锁着屏就说屏幕锁着，没锁就不说', async () => {
    let cases = 0, blamed = 0;
    for (const [verb, session, element] of product(VERBS, SESSIONS, ['0', '1'])) {
      const out = await run(bin, [verb, session, element, '', '', '', '', ''], { timeout: 5000 })
        .then((r) => r.stdout, (e: { stdout: string }) => e.stdout);
      const at = `${verb} ${session} ${element}`;
      if (element === '1') expect(out.trim(), at).toBe('went on');
      else if (session === 'locked') { expect(out, at).toContain('屏幕锁着'); blamed++; }
      else { expect(out, at).not.toContain('锁'); expect(out.trim(), at).not.toBe('went on'); }
      cases++;
    }
    expect([cases, blamed]).toEqual([24, 3]);
  });
});
