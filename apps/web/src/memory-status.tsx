// 记忆页脚：每轮带进上下文的记忆占了多少预算、哪些段没带上、上次整理是什么时候、能不能撤。装不下了才提到最上面。
import { useState, type CSSProperties } from 'react';
import { command, type BoardRead } from './task-thread.tsx';
import { formatThreadTime } from './thread-state.ts';

/** undo：能撤的那次整理在「学到的」里的行号；null 是没得撤。 */
export type MemoryStatusView = { injection_tokens: number; injection_budget: number; truncated: string[]; last_consolidated_at: string | null; undo: number | null };

export const isOver = (s: MemoryStatusView) => s.injection_tokens > s.injection_budget || s.truncated.length > 0;

export function MemoryUsage({ status, read, onChanged }: { status: MemoryStatusView; read: BoardRead; onChanged: () => void }) {
  const { injection_tokens: used, injection_budget: budget, truncated } = status;
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const undo = async () => {
    setConfirming(false); setError('');
    try { await command(read, `/api/learned/${status.undo}/undo`, {}); onChanged(); } catch (e) { setError((e as Error).message); }
  };
  return <section className="mem-usage" aria-label="记忆占用" data-tone={isOver(status) ? 'warn' : undefined}>
    <p className="mem-usage-line">
      <span className="progress-bar" aria-hidden="true"><span style={{ '--done': Math.min(used / Math.max(budget, 1), 1) } as CSSProperties} /></span>
      <span className="progress-count">{used.toLocaleString()} / {budget.toLocaleString()}</span>
      {truncated.length > 0 && <span className="mem-usage-cut">{truncated.length} 段未包含</span>}
    </p>
    {status.last_consolidated_at && <p className="mem-usage-at">整理于 {formatThreadTime(status.last_consolidated_at)}
      {status.undo !== null && (confirming
        ? <span className="confirm-inline" role="group" aria-label="确认撤回整理">撤销这次整理？<button type="button" className="link-btn link-danger" onClick={() => void undo()}>撤销</button><button type="button" className="link-btn" onClick={() => setConfirming(false)}>取消</button></span>
        : <button type="button" className="link-btn" data-undo={status.undo} onClick={() => setConfirming(true)}>撤销</button>)}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
