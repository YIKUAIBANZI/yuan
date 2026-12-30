// Swift 性质测试的公共部分：从源文件里原样剪出要测的那段，连同替身编一个小程序，一行 JSON 问一句。
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const repo = fileURLToPath(new URL('../../../../', import.meta.url));
export const source = (path: string) => readFileSync(join(repo, path), 'utf8');

/** 从 from 那处剪到 to 之前；找不到就红，免得剪出空的还绿着。 */
export function cut(text: string, from: string, to: string): string {
  const a = text.indexOf(from), b = text.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`源码里剪不到：${from} … ${to}`);
  return text.slice(a, b);
}

export async function compile(main: string, others: string[] = []): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-swift-prop-'));
  const file = join(dir, 'main.swift'), bin = join(dir, 'prop');
  writeFileSync(file, main);
  await run('xcrun', ['swiftc', '-swift-version', '5', '-o', bin, file, ...others.map((o) => join(repo, o))], { timeout: 120_000 });
  return bin;
}

export function serve(bin: string, args: string[] = []) {
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
  let errors = '';
  child.stderr.on('data', (d: Buffer) => { errors += d.toString(); });
  createInterface({ input: child.stdout }).on('line', (line) => { waiting.shift()?.resolve(JSON.parse(line)); });
  child.on('exit', (code) => { for (const w of waiting.splice(0)) w.reject(new Error(`小程序退了（${code}）：${errors}`)); });
  return {
    ask: <T>(request: unknown) => new Promise<T>((resolve, reject) => {
      waiting.push({ resolve: resolve as (v: unknown) => void, reject });
      child.stdin.write(`${JSON.stringify(request)}\n`);
    }),
    close: () => { child.kill(); },
  };
}

/** 小程序那头读写一行 JSON 的两句。 */
export const swiftIO = `
func requests() -> AnyIterator<[String: Any]> {
  AnyIterator { readLine().map { try! JSONSerialization.jsonObject(with: Data($0.utf8)) as! [String: Any] } }
}
func reply(_ value: Any) {
  print(String(data: try! JSONSerialization.data(withJSONObject: value), encoding: .utf8)!); fflush(stdout)
}
`;
