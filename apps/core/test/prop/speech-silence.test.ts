import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forAll } from './kit.ts';
import { compile, serve, swiftIO } from './swift-rig.ts';

type Op = ['tick' | 'loud' | 'quiet', number];

describe.skipIf(process.platform !== 'darwin')('按静音收尾', () => {
  let swift: ReturnType<typeof serve>;
  beforeAll(async () => {
    swift = serve(await compile(`
import Foundation
final class Engine: SpeechEngine {
  var onResult: ((String, Bool) -> Void)?
  var onFailure: ((Error) -> Void)?
  var finishes = 0
  func start(locale: String, ready: @escaping (Error?) -> Void) { ready(nil) }
  func append(_ pcm: Data) throws {}
  func finish() { finishes += 1 }
  func cancel() {}
}
func pcm(_ sample: UInt16) -> Data { Data((0..<160).flatMap { _ in [UInt8(sample & 0xff), UInt8(sample >> 8)] }) }
${swiftIO}
for r in requests() {
  let engine = Engine()
  var reason = ""
  let session = SpeechSession(id: "s", engine: engine, emit: { if $0["type"] as? String == "input_end" { reason = $0["reason"] as! String } }, stopCapture: {})
  session.start(locale: "zh-CN")
  var at = -1
  for (i, op) in (r["ops"] as! [[Any]]).enumerated() {
    let kind = op[0] as! String, now = (op[1] as! NSNumber).doubleValue
    if kind == "tick" { session.tick(now: now) } else { session.append(pcm(kind == "loud" ? 3000 : 20), now: now) }
    if at < 0 && engine.finishes > 0 { at = i }
  }
  reply(["at": at, "reason": reason])
}
`, ['apps/mac/SpeechSession.swift']));
  }, 60_000);
  afterAll(() => swift?.close());

  it('开口前至少等满八秒，开口后连续静音满两秒才结束', async () => {
    let beforeVoice = 0, afterVoice = 0, waited = 0;
    await forAll((d) => {
      // 间隔都是 1/8 秒的整数倍，和两个门槛正好相等的情况也抽得到。
      let now = d.int(0, 80) / 8;
      return d.list((): Op => {
        now += d.pick([1, 3, 7, 8, 15, 16, 17, 31, 63, 64]) / 8;
        return [d.pick(['tick', 'tick', 'tick', 'loud', 'quiet'] as const), now];
      }, 1, 14);
    }, async (ops) => {
      const out = await swift.ask<{ at: number; reason: string }>({ ops });
      const opened = ops[0]?.[1] ?? 0;
      let voice: number | null = null, expected = -1, heard = false;
      for (const [i, [kind, now]] of ops.entries()) {
        if (kind === 'loud') voice = now;
        if (kind !== 'tick') continue;
        if (voice === null ? now - opened >= 8 : now - voice >= 2) { expected = i; heard = voice !== null; break; }
        if (now - opened >= 2) waited++;
      }
      expect(out).toEqual({ at: expected, reason: expected < 0 ? '' : 'silence' });
      if (expected >= 0) { if (heard) afterVoice++; else beforeVoice++; }
    }, { runs: 400 });
    expect(beforeVoice).toBeGreaterThan(30);
    expect(afterVoice).toBeGreaterThan(30);
    expect(waited).toBeGreaterThan(100);
  }, 30_000);
});
