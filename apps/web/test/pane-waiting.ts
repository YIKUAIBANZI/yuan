import type { ConversationView } from '@yuan/shared';
import type { Grouped } from '../src/ui-state.ts';
import { waitingOf } from '../src/waiting.ts';

// 任务页和角标吃的是同一份清单，测试里也从同一份数据算，不手写假的。
export const waitingFor = (grouped: Grouped, taskConvs: ConversationView[] = [], skills = 0) => waitingOf({ grouped, taskConvs, channels: [], skills }, []);
