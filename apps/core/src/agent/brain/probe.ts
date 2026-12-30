// 主人加模型前真发一句"hi"试通。给他看的话只由状态码和错误类别来，绝不带上游原文：上游报错里可能回显半截密钥。
import { jevJudge } from '../ack.ts';
import type { Jev } from '../intent.ts';
import { modelFor } from '../model.ts';
import type { ModelSpec } from '../model.ts';
import { errorStatus } from './failure.ts';

const PROBE_TIMEOUT_MS = 20_000;

export function probeWord(errorMessage: string | undefined): string {
  const status = errorStatus(errorMessage);
  if (status === 401 || status === 403) return '密钥不对';
  if (status === 404) return '地址或模型 ID 不对';
  if (status === 429) return '限流了';
  if (status !== null) return `服务报错 ${status}`;
  // 没有状态码就是没拿到响应：SDK 只分超时和连不上两类。
  return /timed? ?out|timeout|abort/i.test(errorMessage ?? '') ? '超时了' : '连不上这个地址';
}

/** 通了返回 undefined，不通返回一句短话。 */
export async function probeModel(spec: ModelSpec, apiKey: string): Promise<string | undefined> {
  const { models, got, fetch } = modelFor(spec);
  if (!got) return '地址或模型 ID 不对';
  const answer = await models.complete(got, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
    { apiKey, maxTokens: 16, maxRetries: 0, timeoutMs: PROBE_TIMEOUT_MS, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS + 1000), ...(fetch && { fetch }) });
  return answer.stopReason === 'error' || answer.stopReason === 'aborted' ? probeWord(answer.errorMessage) : undefined;
}

/** 接 Jev 前真问一道是非题。jevJudge 的报错带上游原文，这里只取状态码。 */
export async function probeJev(jev: Jev): Promise<string | undefined> {
  try {
    await jevJudge(jev).judge({ said: '', owner: 'hi' }, AbortSignal.timeout(PROBE_TIMEOUT_MS));
    return undefined;
  } catch (error) {
    const status = /^Jev (\d{3}):/.exec((error as Error).message)?.[1];
    if (status) return probeWord(`${status}: `);
    if ((error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError') return '超时了';
    // fetch 本身抛 TypeError 是没连上；连上了但回的不是 Jev 的形状，多半是地址或模型填错了。
    return error instanceof TypeError ? '连不上这个地址' : '地址或模型 ID 不对';
  }
}
