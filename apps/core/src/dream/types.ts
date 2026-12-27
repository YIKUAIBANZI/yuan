import type { Ledger } from '../ledger/db.ts';
import type { MemoryModelOptions } from '../memory/llm.ts';
import type { MemoryWriter } from '../memory/writer.ts';

// 夜里消化（B17）：空闲时按固定顺序跑的几件事。每件事自己不直接写记忆，改动各走各的口子，并在「学到的」里留一行。

/** draft 不在夜里那串里：活一收下就起草技能，只借这张表记看到了哪。 */
export type DreamJob = 'consolidate' | 'taste' | 'improve' | 'skills' | 'repo_notes' | 'draft';
// 先改再看试用：被纠正过的技能改好了就重新试用，不用问他要不要归档。
export const DREAM_ORDER: readonly DreamJob[] = ['consolidate', 'taste', 'improve', 'skills', 'repo_notes'];

export type DreamReport = { job: DreamJob; status: 'ok' | 'noop' | 'failed'; changes: number; lines: string[] };
export type DreamContext = MemoryModelOptions & { dataDir: string; ledger: Ledger; writer: MemoryWriter; now: () => Date; signal: AbortSignal; botsChanged?: () => void };
/** toSeq：这一次看到流水的哪个 device_seq，下次从它后面接着看；不按流水走的任务不给。 */
export type DreamResult = Omit<DreamReport, 'job'> & { toSeq?: number };
export type DreamJobFn = (ctx: DreamContext) => Promise<DreamResult>;
