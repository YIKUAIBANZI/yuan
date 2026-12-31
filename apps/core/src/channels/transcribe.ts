// 渠道发来的语音（Telegram、飞书、WhatsApp 的语音条）在本机转成字，元按主人说的话处理。微信自带转写，不走这里。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { platform } from '../platform/index.ts';

const SOURCE = fileURLToPath(new URL('./transcribe.swift', import.meta.url));
// 装给别人的包带着编好的；从源码跑没有这个文件，第一次用时现编。
const BUNDLED = fileURLToPath(new URL('../../native/transcribe', import.meta.url));
const run = promisify(execFile);

/** 文件路径 → 听出来的字（可能是空串）；转不了抛主人看得懂的那句。 */
export type Transcribe = (path: string) => Promise<string>;

export const isAudio = (path: string) => /\.(ogg|oga|opus|m4a|mp3|wav|aac|amr|caf)$/i.test(path);

/** 第一次用时编助手（几秒），源码改了重编；之后一条语音零点几秒。 */
export function transcriber(dataDir: string): Transcribe {
  const bundled = existsSync(BUNDLED);
  const bin = bundled ? BUNDLED : join(dataDir, 'run', 'transcribe');
  let built: Promise<void> | null = null;
  const build = async () => {
    if (!platform.info.can.transcribe) throw new Error('这台电脑上还不能把语音转成字');
    // 本机转写用的系统模型从 macOS 26（Darwin 25）才有，旧系统上助手连起都起不来。
    if (Number.parseInt(release(), 10) < 25) throw new Error('把语音转成字要 macOS 26 以上');
    if (bundled) return;
    if (existsSync(bin) && statSync(bin).mtimeMs >= statSync(SOURCE).mtimeMs) return;
    mkdirSync(dirname(bin), { recursive: true });
    await run('xcrun', ['swiftc', '-O', '-parse-as-library', SOURCE, '-o', `${bin}.tmp`]).catch((e: { code?: unknown; stderr?: string; message: string }) => {
      throw new Error(e.code === 'ENOENT' ? '这台 Mac 没装 Xcode 命令行工具，编不了转写助手' : `编不了转写助手：${(e.stderr || e.message).trim().split('\n')[0]}`);
    });
    platform.files.rename(`${bin}.tmp`, bin);
  };
  return async (path) => {
    built ??= build().catch((error: unknown) => { built = null; throw error; });
    await built;
    const r = await run(bin, [path], { encoding: 'utf8', timeout: 120_000 })
      .catch((e: { stderr?: string; message: string }) => { throw new Error(e.stderr?.trim() || e.message); });
    return r.stdout.trim();
  };
}
