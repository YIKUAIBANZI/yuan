import type { FailureAction } from '@yuan/shared';
import { yuanCommand } from '../../command.ts';

export const BRAIN_WAIT_NOTICE = '大脑额度满了或暂时掉线了，消息我留着，接上就回。';
// 这两类等不好，要 Banz 动手，所以和"连不上"分开说。
export const PERMANENT_FAILURES: Record<number, string> = { 401: '模型 key 无效', 402: '模型账户余额不足' };
// 失败那句话和「接下来怎么办」放在一起，看板直接显示，不自己写文案。
export const NO_MODEL = '还没配置模型，消息已记录';
export const NO_KEY = '模型 key 缺失，消息已记录';
export const NO_CONNECTION = '暂时连不上模型';
export const NO_BRAIN = '先后次序里没有能用的模型，消息已记录';
const MONTH_FULL = '这个月花到你设的上限了';
export const monthFullText = (cap: number) => `${MONTH_FULL}（$${cap}），消息我留着`;
export const isMonthFull = (text: string) => text.startsWith(MONTH_FULL);
const FAILURE_HINTS: Record<string, string> = {
  [NO_CONNECTION]: '消息我留着，接上就回，不用重发。',
  [PERMANENT_FAILURES[401] as string]: '消息已记录。换上能用的 key，会自动接着回。',
  [PERMANENT_FAILURES[402] as string]: '消息已记录。充值后会自动接着回。',
  [NO_KEY]: '存好 key 会自动接着回；缺什么用这条命令查',
  [NO_MODEL]: '到模型页加一个模型，消息会接着处理，不用重发。',
  [NO_BRAIN]: '在模型页连上一家，消息会接着处理，不用重发。',
};
/** 这几种要主人去模型页动手。 */
const MODEL_PAGE_FAILURES = new Set([NO_MODEL, NO_KEY, NO_BRAIN, ...Object.values(PERMANENT_FAILURES)]);
export const failureAction = (text: string | undefined): FailureAction | undefined => text === undefined ? undefined : isMonthFull(text) ? 'usage' : MODEL_PAGE_FAILURES.has(text) ? 'models' : undefined;
export const failureHint = (text: string | undefined) => text === undefined ? undefined : isMonthFull(text) ? '把上限调高，或者到了下个月，会自动接着回。' : FAILURE_HINTS[text];
export const STOPPED_TEXT = '停了这一轮。';
export const errorFields = (error: unknown) => error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
export const failureCommand = (text: string | undefined, dataDir: string) => text === NO_KEY ? yuanCommand(dataDir, 'doctor') : undefined;
