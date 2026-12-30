import type { YuanTool } from '../types.ts';

// 前台一轮动手这么多次或这么久还没收尾，聊天就一直被占着，该交给工人了。
const FRONT_CALLS = 3;
const FRONT_MS = 60_000;
const HANDS = new Set(['bash', 'read_file', 'write_file', 'web_search', 'web_fetch']);
// 主人的 Chrome 和他选的 Profile 工人拿不到，催它交出去也没人能接。
const counted = (name: string) => HANDS.has(name) || (name.startsWith('mcp__') && !/^mcp__(chrome|profile)__/.test(name));

/** 前台一轮一份：过线后每次结果末尾提醒交出去，交不交由模型判。 */
export function frontBudget(tools: YuanTool[]): YuanTool[] {
  let calls = 0;
  let first = 0;
  return tools.map((tool) => !counted(tool.name) ? tool : { ...tool, execute: async (...args) => {
    calls += 1;
    first ||= Date.now();
    const result = await tool.execute(...args);
    const ms = Date.now() - first;
    if (calls < FRONT_CALLS && ms < FRONT_MS) return result;
    return { ...result, content: [...result.content, { type: 'text', text: `\n这一轮你在前台已经动手 ${calls} 次、${Math.round(ms / 1000)} 秒，聊天一直被占着。够答了就现在答；不够就停手，把查到的结论、路径和链接写进 context，用 dispatch_task 交给工人接着做，先回主人一句做到哪了。他说了要你自己做的除外。` }] };
  } });
}
