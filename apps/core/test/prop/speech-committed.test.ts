import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forAll } from './kit.ts';
import { compile, cut, serve, source, swiftIO } from './swift-rig.ts';

describe.skipIf(process.platform !== 'darwin')('本机听写拼字', () => {
  let swift: ReturnType<typeof serve>;
  beforeAll(async () => {
    const engine = source('apps/mac/Speech.swift');
    const received = cut(engine, '  private func received(', '\n  func append(');
    // 识别结果流读完时那两句也是源码原样。
    const drain = cut(engine, 'for try await result in transcriber.results', '          } catch');
    swift = serve(await compile(`
import Foundation
struct Result { let text: AttributedString; let isFinal: Bool }
struct Transcriber { let results: AsyncStream<Result> }
final class Engine {
  var onResult: ((String, Bool) -> Void)?
  private var committed = "", cancelled = false
  ${received}
  func drain(_ transcriber: Transcriber) async throws {
    ${drain}
  }
}
${swiftIO}
for r in requests() {
  let engine = Engine()
  var seen: [[Any]] = []
  engine.onResult = { seen.append([$0, $1]) }
  let results = AsyncStream<Result> { c in
    for e in r["events"] as! [[Any]] { c.yield(Result(text: AttributedString(e[0] as! String), isFinal: e[1] as! Bool)) }
    c.finish()
  }
  let done = DispatchSemaphore(value: 0)
  Task.detached { try! await engine.drain(Transcriber(results: results)); done.signal() }
  done.wait()
  reply(seen)
}
`));
  }, 60_000);
  afterAll(() => swift?.close());

  it('任意分段和停顿，每次上报都是全部已定稿段加当前这段', async () => {
    let finals = 0, revisedAfterPause = 0;
    await forAll((d) => d.list(() => [d.text(['帮', '我', '看', '接口', '，', '。', ' ', '😀', 'ok'], 4), d.int(0, 2) === 0] as const, 0, 10), async (events) => {
      const seen = await swift.ask<[string, boolean][]>({ events });
      let settled = '';
      const expected: [string, boolean][] = events.map(([text, isFinal]) => {
        if (!isFinal) { if (settled) revisedAfterPause++; return [settled + text, false]; }
        settled += text; finals++; return [settled, false];
      });
      expect(seen).toEqual([...expected, [settled, true]]);
    }, { runs: 300 });
    expect(finals).toBeGreaterThan(200);
    expect(revisedAfterPause).toBeGreaterThan(200);
  }, 30_000);
});
