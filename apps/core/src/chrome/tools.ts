// 给模型的那几件：认标签页、开页、接手、留着；页面上的操作交给 Playwright 那台，这里只在前后各看一眼。
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { BrowserSites } from '@yuan/shared';
import type { ToolClient } from '../agent/mcp.ts';
import { ROUTE } from '../agent/device-notes.ts';
import { browserTools, hostOf, siteOf } from '../agent/mcp-browser.ts';
import { Refusal, type ChromeDesk } from './desk.ts';

const task = z.string().min(1).describe('这件事的名字，写在标签组上给主人看：一个贴切的 emoji 加几个字，如「🔎 比三家机票」。同一件事每次写一样的');
const inputs = {
  tabs: z.object({}),
  open_tab: z.object({ url: z.string(), task }),
  use_tab: z.object({ tab: z.int().describe('tabs 列出来的编号'), task }),
  keep_tabs: z.object({ tabs: z.array(z.int()).min(1).describe('要留着的编号') }),
};
type Own = keyof typeof inputs;
const about = (yours: boolean): Record<Own, string> => ({
  tabs: `列出${yours ? '主人自己的 Chrome ' : '主人给元的浏览器选的那个 Profile '}里现在开着的标签页：编号、标题、网址、在哪个标签组，最近看过的在前。他说「我开着的那个页面」「这几个标签页」、或者照次序该用这台时，先用它认出是哪一页。${yours ? '主人 Chrome 里的事都走这一套；list_browsers、open_url 那套留给别的浏览器，或者这套说没连上的时候。' : ''}`,
  open_tab: `在${yours ? '主人的 Chrome ' : '那个 Profile '}里后台新开一页，收进以这件事命名的标签组，用的是他的登录，不打断他正在看的页。${yours ? '他没点名用哪台时，先后看元的浏览器（browser）那个 browser_navigate 的说明；没有那台就用这个。' : ''}${ROUTE}`,
  use_tab: '接手主人已经开着的一页，或切回这件事里开过的另一页，之后的操作都在这页上做。他的页留在原处，用完放开，不会关。他已经开着的页就接手，别再开一份。',
  keep_tabs: '自己开的页在这一轮说完话后自动关掉；页面本身就是要交给主人的（他要看的结果、填到一半等他登录或付款的），用它点名留着。查资料路过的不留。',
});
/** 不碰当前页的：调完不用再看落在哪。 */
export const stillTools = new Set<string>(['tabs', 'keep_tabs']);

const pageTools = new Set([...browserTools].filter((t) => t !== 'browser_tabs' && t !== 'browser_close'));
type Result = { content: { type: string; text?: string }[]; isError?: boolean; _meta?: object };
const say = (text: string): Result => ({ content: [{ type: 'text', text }] });

export function withTabs(pages: ToolClient, desk: ChromeDesk, sites: () => BrowserSites): ToolClient {
  const told = about(desk.yours);
  const list = async () => {
    const tabs = await desk.tabs();
    const shown = tabs.filter((t) => siteOf(hostOf(t.url) ?? '', sites()).mode !== 'block');
    const hidden = tabs.length - shown.length;
    return say([...shown.map((t) => `- ${t.id} ${JSON.stringify(t.title)} ${t.url}${[t.looking && '正在看', t.mine && '你开的', t.group && `组「${t.group}」`].filter(Boolean).map((x) => ` · ${x}`).join('')}`),
      ...(hidden ? [`另有 ${hidden} 页在主人不许去的网站，没列`] : []), ...(tabs.length ? [] : ['一个网页都没开'])].join('\n'));
  };
  const own: { [K in Own]: (turn: string, args: z.infer<(typeof inputs)[K]>) => Promise<Result> } = {
    tabs: list,
    open_tab: async (turn, { url, task: title }) => {
      const id = await desk.open(turn, title);
      return land(turn, 'browser_navigate', { url }, `新开的标签页 ${id}`);
    },
    use_tab: async (turn, { tab, task: title }) => {
      await desk.use(turn, title, tab);
      return land(turn, 'browser_snapshot', {}, `接手了标签页 ${tab}`);
    },
    keep_tabs: async (turn, { tabs }) => {
      const kept = desk.keep(turn, tabs);
      return say(kept.length ? `会留着：${kept.join('、')}` : '这几个编号不是这一轮开的，主人自己的页本来就不会关');
    },
  };
  const page = async (turn: string, name: string, args: object, note?: string): Promise<Result> => {
    const { result, popped } = await desk.act(turn, () => pages.callTool({ name, arguments: args as Record<string, unknown> }) as Promise<Result>);
    const notes = [...(note ? [note] : []), ...popped.map((id) => `点开了新标签页 ${id}，要看它就 use_tab`)];
    return notes.length ? { ...result, content: [...notes.map((text) => ({ type: 'text', text })), ...result.content] } : result;
  };
  // 换页后的第一步。Playwright 要一小会儿才知道旧线断了，撞上就再来一次：这两步重做都没有后果。
  const land = async (turn: string, name: string, args: object, note: string): Promise<Result> => {
    for (let left = 5; ; left--) {
      const r = await page(turn, name, args, note);
      if (!left || !r.isError || !r.content.some((c) => c.text?.includes('has been closed'))) return r;
      await sleep(100);
    }
  };
  return {
    listTools: async (...args) => {
      const listed = await pages.listTools(...args);
      return { ...listed, tools: [...(Object.keys(inputs) as Own[]).map((name) => ({ name, description: told[name], inputSchema: z.toJSONSchema(inputs[name]) as { type: 'object' } })),
        ...listed.tools.filter((t) => pageTools.has(t.name))] };
    },
    callTool: async ({ name, arguments: args = {}, _meta }) => {
      const turn = String((_meta as { turn?: string } | undefined)?.turn);
      const run = async () => {
        if (!(name in inputs)) return page(turn, name, args);
        const parsed = inputs[name as Own].safeParse(args);
        if (!parsed.success) throw new Refusal(z.prettifyError(parsed.error));
        return own[name as Own](turn, parsed.data as never);
      };
      return await run().catch((e: unknown) => {
        if (!(e instanceof Refusal)) throw e;
        return { ...say(e.message), isError: true, _meta: { refused: true } };
      }) as Awaited<ReturnType<ToolClient['callTool']>>;
    },
    close: () => pages.close(),
  };
}
