import type { Platform } from './types.ts';
import { mac } from './mac/index.ts';
import { windows } from './windows/index.ts';

/** 全仓库只有这里看 process.platform。Linux 只在 CI 里跑测试，走 mac 那份里通用的 POSIX 部分。 */
export const platform: Platform = process.platform === 'win32' ? windows : mac;
/** 命令超时用。模型爱写 `npm test | tail -40`：连 tail 一起杀，它攒着的输出就丢了，模型不知道卡在哪。
 *  先 killWorking，管道断了 tail 自己会吐完；FLUSH_MS 之后再杀整组。 */
export const FLUSH_MS = 1000;
/** npm 上按平台分的包怎么叫这台：win32-x64。 */
export const npmPlatform = `${process.platform}-${process.arch}`;
export type * from './types.ts';
