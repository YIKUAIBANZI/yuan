import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAudio, transcriber } from '../src/channels/transcribe.ts';

it('认得各渠道语音条的后缀，别的文件不算', () => {
  expect(['voice-1.ogg', 'audio-2.opus', 'a.M4A', 'x.mp3', 'y.wav', 'z.oga'].every(isAudio)).toBe(true);
  expect(['photo.jpg', 'notes.txt', 'ogg', 'clip.mp4'].some(isAudio)).toBe(false);
});

describe.skipIf(process.platform !== 'darwin')('本机转写助手（真编、真模型）', () => {
  it('把 Telegram 那种 Ogg Opus 语音条转成字：停顿前后都在、带标点；坏文件说原因', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-transcribe-'));
    // 夹具：系统 TTS 念「帮我看看元的接口有没有问题」，停 3 秒，再念「然后把结果发给我」，压成 Telegram 语音条那种 16k Ogg Opus。
    const ogg = fileURLToPath(new URL('./fixtures/voice-zh.ogg', import.meta.url));
    const transcribe = transcriber(join(dir, 'data'));
    const said = await transcribe(ogg);
    expect(said).toMatch(/接口有没有问题.*然后把结果发给我/);
    expect(said).toMatch(/[，。,.]/);
    const bad = join(dir, 'bad.ogg');
    writeFileSync(bad, 'not audio');
    await expect(transcribe(bad)).rejects.toThrow(/\S/);
  }, 200_000);
});
