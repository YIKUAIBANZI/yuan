import type { Ledger } from '../ledger/db.ts';
import type { MemoryModelOptions } from '../memory/llm.ts';
import type { MemoryWriter } from '../memory/writer.ts';

// 夜里消化（B17）：空闲时按固定顺序跑的几件事。每件事自己不直接写记忆，改动各走各的口子，并在「学到的」里留一行。

/** draft 不在夜里那串里：活一收下就起草技能，只借这张表记看到了哪。 */
export type DreamJob = 'consolidate' | 'taste' | 'improve' | 'skills' | 'repo_notes' | 'draft';
// 口味在前：它认出来的纠正，当晚就拿去改技能。
export const DREAM_ORDER: readonly DreamJob[] = ['consolidate', 'taste', 'improve', 'skills', 'repo_notes'];

export type DreamReport = { job: DreamJob; status: 'ok' | 'noop' | 'failed'; changes: number; lines: string[] };
export type DreamContext = MemoryModelOptions & { dataDir: string; ledger: Ledger; writer: MemoryWriter; now: () => Date; signal: AbortSignal; botsChanged?: () => void };
/** toSeq：这一次看到哪，下次从它后面接着看。taste 是流水的 device_seq，improve 是 feedback 的编号；别的不给。 */
export type DreamResult = Omit<DreamReport, 'job'> & { toSeq?: number };
export type DreamJobFn = (ctx: DreamContext) => Promise<DreamResult>;
