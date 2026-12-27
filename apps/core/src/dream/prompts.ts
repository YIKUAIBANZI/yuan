import type { Ledger } from '../ledger/db.ts';
import { live, syncRelease } from '../versions/index.ts';
import { learn } from './learned.ts';

// 夜里任务的提示词都在 versions 表里：启动时同步一次，跑的时候只读 live。

type PromptArtifact = `prompt:${string}`;

/** 发新版带的提示词：没人改过的直接换上；主人改过的不自动换，在「学到的」里记一行告诉他怎么换。 */
export function syncPrompt(ledger: Ledger, artifact: PromptArtifact, text: string): void {
  const r = syncRelease(ledger, artifact, text);
  if (typeof r === 'object') learn(ledger, { kind: 'prompt_proposed', artifact, version: r.proposed,
    line: `新版改了「${artifact.slice('prompt:'.length)}」这段提示词，你改过它所以没自动换；要换上：yuan rollback ${artifact}@${r.proposed}` });
}

/** 没有 live 就是启动时没同步，直接抛。 */
export function livePrompt(ledger: Ledger, artifact: PromptArtifact): string {
  const body = live(ledger, artifact)?.body;
  if (!body) throw new Error(`${artifact} 没有 live 版本`);
  return body;
}
