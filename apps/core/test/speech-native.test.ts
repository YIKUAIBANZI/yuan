import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);

describe.skipIf(process.platform !== 'darwin')('Mac 语音会话（真 Swift 会话、假识别引擎，无麦克风权限）', () => {
  let executable: string;
  let directory: string;
  let sdkPath: string;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'yuan-speech-'));
    executable = join(directory, 'speech-session-test');
    const { stdout: sdk } = await run('xcrun', ['--show-sdk-path']);
    sdkPath = sdk.trim();
    await run('xcrun', ['swiftc', '-sdk', sdk.trim(), '-swift-version', '5', '-o', executable,
      'apps/mac/SpeechSession.swift', 'apps/core/test/fixtures/speech-session-test.swift'], { timeout: 120_000 });
  }, 130_000);

  it('桌面壳编入完整语音桥接，并声明麦克风和识别用途', async () => {
    const tokens = join(directory, 'Tokens.swift');
    await run('node', ['apps/mac/tokens.mjs', 'apps/web/src/styles/tokens.css', tokens]);
    await run('xcrun', ['swiftc', '-sdk', sdkPath, '-swift-version', '5', '-typecheck', tokens,
      'apps/mac/Yuan.swift', 'apps/mac/DockIcon.swift', 'apps/mac/Notify.swift', 'apps/mac/Hotkey.swift', 'apps/mac/Supervisor.swift', 'apps/mac/Speech.swift', 'apps/mac/SpeechSession.swift',
      '-framework', 'Cocoa', '-framework', 'WebKit', '-framework', 'Carbon', '-framework', 'AVFoundation', '-framework', 'Speech', '-framework', 'UserNotifications'], { timeout: 120_000 });
    const build = readFileSync('apps/mac/build.sh', 'utf8');
    expect(build).toContain('<key>NSMicrophoneUsageDescription</key>');
    expect(build).toContain('<key>NSSpeechRecognitionUsageDescription</key>');
    expect(build).toContain('$here/Speech.swift $here/SpeechSession.swift');
    // 壳的监督逻辑和语音桥接都得编进同一个包：Yuan.swift 两边都用到。
    expect(build).toContain('$here/Supervisor.swift $here/Speech.swift $here/SpeechSession.swift');
  }, 130_000);

  it('真 Apple 本机引擎转写一段中间停三秒的中文：停顿前后的字都在，带标点，只给一次 final', async () => {
    const wav = join(directory, 'pause.wav');
    await run('say', ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', wav, '帮我看看接口有没有问题 [[slnc 3000]] 然后把结果发给我']);
    const binary = join(directory, 'speech-apple-test');
    await run('xcrun', ['swiftc', '-sdk', sdkPath, '-swift-version', '5', '-parse-as-library', '-o', binary,
      'apps/mac/Speech.swift', 'apps/mac/SpeechSession.swift', 'apps/core/test/fixtures/speech-apple-test.swift',
      '-framework', 'AVFoundation', '-framework', 'Speech', '-framework', 'WebKit'], { timeout: 120_000 });
    const { stdout } = await run(binary, [wav], { timeout: 60_000 });
    const events = JSON.parse(stdout) as { type: string; text?: string; reason?: string }[];
    const types = events.map(e => e.type);
    expect(types[0]).toBe('ready');
    expect(types.slice(-2)).toEqual(['final', 'end']);
    expect(types.filter(t => t === 'final')).toHaveLength(1);
    const final = events.find(e => e.type === 'final')?.text ?? '';
    expect(final).toMatch(/接口有没有问题.*然后把结果发给我/);
    expect(final).toMatch(/[，。,.]/);
    // 停顿后的 partial 仍带着停顿前的字（老引擎在这里会清掉前半句）。
    const after = events.filter(e => e.type === 'partial' && e.text?.includes('然后'));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every(e => e.text?.includes('接口'))).toBe(true);
  }, 200_000);

  for (const [scenario, behavior] of [
    ['wav-pipeline', '从 16kHz WAV 文件读 PCM，经过会话到最终文本事件'],
    ['partial-snapshots', 'partial 保持整段快照，不与前一次拼接'],
    ['manual-finish', '停止采音后等 final，最后几个字不会丢'],
    ['silence', '有声音后静音满两秒才结束，并等待最终文本'],
    ['cancel-starting', '授权等待中取消，不再开始采音或识别'],
    ['cancel-late', '取消和结束只发一次，迟到的识别结果不会插入草稿'],
    ['engine-failure', '引擎启动、写入或回调出错都释放会话并结束'],
    ['final-timeout', '收尾超时明确报错，不把未确认的 partial 当 final'],
    ['initial-silence', '开口前给八秒，一直无声才自动停止'],
    ['invalid-pcm', '拒绝空音频、半个样本和过大的音频块'],
    ['repeated-finish', '连续点停止只结束识别输入一次'],
    ['automatic-final', '引擎自行给 final 时停止采音并且只提交一次'],
    ['slow-ready', '模型准备好之前不收音、不按静音停；准备中停止算取消，准备失败报错'],
    ['level', '音量按 0.1 秒窗口的峰值报 0–1，没变不重发，收尾后不再报'],
    ['permissions', '设置页的麦克风、语音识别两行：已允许没有动作，没问过给「允许」，拒过给「去系统设置」'],
  ] as const) {
    it(behavior, async () => {
      const result = await run(executable, [scenario, directory], { timeout: 10_000 });
      expect(result.stdout.trim()).toBe(`PASS ${scenario}`);
    });
  }
});
