// Swift 小助手（main.swift 那几个文件）怎么编、怎么跑。电脑操控全靠它；元自己的浏览器借它起 Chrome，免得蹦到主人眼前。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { platform } from '../platform/index.ts';

const SOURCES = fileURLToPath(new URL('.', import.meta.url));
// 装给别人的包带着编好的，那台机器不一定有 swiftc；从源码跑没有这个文件，现编。
const BUNDLED = fileURLToPath(new URL('../../native/computer-helper', import.meta.url));

/** 怎么跑助手：命令加前几个参数。真的是随包带的，或编到数据目录里的那个；测试换成 [node, 假脚本]。 */
export type Helper = string[];
export const helperOf = (dataDir: string): Helper => [existsSync(BUNDLED) ? BUNDLED : join(dataDir, 'run', 'computer-helper')];

/** 跑一次助手，回它印的那行；失败抛它说的那句（没权限、没装）。 */
export async function runHelper(helper: Helper, args: string[]): Promise<string> {
  const [command, ...prefix] = helper as [string, ...string[]];
  const r = await promisify(execFile)(command, [...prefix, ...args], { encoding: 'utf8', timeout: 30_000 })
    .catch((e: { stderr?: string; message: string }) => { throw new Error(e.stderr?.trim() || e.message); });
  return r.stdout.trim();
}

const building = new Map<string, Promise<void>>();
/** 没编过或比源码旧就现编（第一次十几秒），两台一起要也只编一次。编不了抛主人看得懂的那句，显示在开关那行。 */
export function buildHelper(dataDir: string): Promise<void> {
  const [bin] = helperOf(dataDir) as [string];
  if (bin === BUNDLED) return Promise.resolve();
  const now = building.get(bin) ?? compile(bin).finally(() => building.delete(bin));
  building.set(bin, now);
  return now;
}
async function compile(bin: string): Promise<void> {
  const sources = readdirSync(SOURCES).filter((f) => f.endsWith('.swift')).map((f) => join(SOURCES, f));
  if (existsSync(bin) && sources.every((f) => statSync(bin).mtimeMs >= statSync(f).mtimeMs)) return;
  mkdirSync(dirname(bin), { recursive: true });
  // core 和起浏览器的小脚本可能同时在编，各写各的。
  const tmp = `${bin}.${process.pid}.tmp`;
  await promisify(execFile)('/usr/bin/swiftc', ['-O', ...sources, '-o', tmp]).catch((e: { code?: unknown; stderr?: string; message: string }) => {
    throw new Error(e.code === 'ENOENT' ? '这台 Mac 没装 Xcode 命令行工具，编不了电脑操控的助手' : `编不了电脑操控的助手：${(e.stderr || e.message).trim().split('\n')[0]}`);
  });
  platform.files.rename(tmp, bin);
}
