import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// 工人连上游模型失败、自己在重试：三家报法不一样，都翻成一句。
export const upstreamText = (status: number | null): string => status === 429 ? '上游限流' : status === null ? '和上游断了' : `上游报错 ${status}`;
/** 带上状态码：有码说明上游答话了、网是通的，接回原会话也还是这个模型（q637）。 */
export type UpstreamRetry = { text: string; status: number | null };
export const upstreamRetry = (status: number | null): UpstreamRetry => ({ text: upstreamText(status), status });

/** codex-acp 把重试放在 session_info_update 的 _meta 里；不是重试给 null。 */
export function codexRetry(update: unknown): UpstreamRetry | null {
  const error = (update as { _meta?: { codex?: { error?: { willRetry?: unknown; codexErrorInfo?: unknown } } } })._meta?.codex?.error;
  if (error?.willRetry !== true) return null;
  const info = error.codexErrorInfo;
  const status = info !== null && typeof info === 'object' ? (Object.values(info)[0] as { httpStatusCode?: unknown } | null)?.httpStatusCode : null;
  return upstreamRetry(typeof status === 'number' ? status : null);
}

/**
 * Antigravity 连不上模型时闷头重试（约 2 分钟 8 次），ACP 里一个字不说；放弃了又按正常结束收工，最后一句的说法还会变。
 * 两样都只能从它自己的会话库认：step_type 17，重试是 API error (attempt N)；放弃那行的文字按错误有好几种，不认文字，只看最后一行停在报错上（做完了最后一行是模型的回答）。
 * 它的库没有公开格式，位置和文字都随版本变过（以上是 1.6.2）；认不出来就当没有。
 */
const ANTIGRAVITY_POLL_MS = 10_000;
export type AntigravityWatch = { gaveUp(): boolean; stop(): void };
export function watchAntigravity(home: string, sessionId: string, onRetry: (retry: UpstreamRetry) => void, everyMs = ANTIGRAVITY_POLL_MS, failed: (error: unknown) => void = () => {}): AntigravityWatch {
  const file = join(home, '.gemini/antigravity-cli/conversations', `${sessionId}.db`);
  const query = <T>(run: (db: Database.Database) => T): T => {
    const db = new Database(file, { readonly: true, timeout: 200 });
    try { return run(db); } finally { db.close(); }
  };
  let seen = -1; let broken = false;
  const poll = (report: boolean) => {
    if (broken || !existsSync(file)) return;
    try {
      const rows = query((db) => db.prepare("SELECT idx,step_payload AS payload FROM steps WHERE step_type=17 AND idx>? AND instr(step_payload,CAST('API error (attempt' AS BLOB))>0 ORDER BY idx").all(seen) as { idx: number; payload: Buffer }[]);
      for (const row of rows) {
        seen = row.idx;
        const status = /(?:HTTP|code) (\d{3})\)/.exec(row.payload.toString('utf8'))?.[1];
        if (report) onRetry(upstreamRetry(status ? Number(status) : null));
      }
    } catch (error) {
      // 它正在写就下一拍再读；格式变了就不再读，退回按多久没动静判断。
      if (!(error instanceof Database.SqliteError && error.code.startsWith('SQLITE_BUSY'))) { broken = true; failed(error); }
    }
  };
  poll(false);
  const timer = setInterval(() => { poll(true); }, everyMs);
  return {
    /** 收工时问一次：先补上最后一拍的重试（决定接不接回去要看最后的状态码），再看最后一行是不是报错。叫停的也停在报错上，调用方先排除。 */
    gaveUp() {
      poll(true);
      try {
        return query((db) => db.prepare('SELECT step_type FROM steps ORDER BY idx DESC LIMIT 1').pluck().get()) === 17;
      } catch (error) { failed(error); return false; } // 库又搬了家也走这里：留一条日志，不把做完的活判成没做完。
    },
    stop() { clearInterval(timer); },
  };
}
