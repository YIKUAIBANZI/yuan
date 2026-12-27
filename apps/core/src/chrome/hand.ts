// 主人看得见元正在用他的哪一页、点在哪儿：页里画元的光标，标签页图标上打标记（画法在 computer/page-cursor.js）。
// 跑在单独的脚本世界里，页面脚本碰不到。只是给人看的，画不出来不耽误操作。
import { readFileSync } from 'node:fs';
import type { Link } from './link.ts';

const WORLD = 'yuan';
const SOURCE = `globalThis.yuanCursor = {};\n${readFileSync(new URL('../computer/page-cursor.js', import.meta.url), 'utf8')}`;
/** 隔一会儿报一声还在用；页面那头几秒没听到就自己收拾。 */
const BEAT_MS = 2000;

export class Hand {
  private readonly link: Pick<Link, 'call'>;
  private page: { tabId: number; frameId: string; at: string; world?: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  constructor(link: Pick<Link, 'call'>) { this.link = link; }

  async take(tabId: number, frameId: string): Promise<void> {
    this.page = { tabId, frameId, at: '' };
    await this.send(tabId, 'Page.enable');
    await this.send(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: SOURCE, worldName: WORLD, runImmediately: true });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.stay(), BEAT_MS);
    this.stay();
  }

  stay(): void { if (this.page && !this.busy) void this.say(`stay(${this.page.at})`); }

  move(x: number, y: number, press: boolean): void {
    if (!this.page) return;
    this.page.at = `${x},${y}`;
    void this.say(`${press ? 'press' : 'stay'}(${x},${y})`);
  }

  /** 页还接着就当场收拾，不等回音；已经断了的，页面那头自己会收。 */
  leave(attached: boolean): void {
    const page = this.page;
    this.page = undefined;
    clearInterval(this.timer);
    if (attached && page?.world !== undefined) void this.send(page.tabId, 'Runtime.evaluate', { expression: 'yuanCursor.off()', contextId: page.world }).catch(() => undefined);
  }

  // 每次现问脚本世界的编号：翻一页就换一个，问同名的会回已有的那个。页面正在翻、弹着对话框时说不进去，下一声再说。
  private async say(what: string): Promise<void> {
    const page = this.page;
    if (!page) return;
    this.busy = true;
    try {
      page.world = (await this.send<{ executionContextId: number }>(page.tabId, 'Page.createIsolatedWorld', { frameId: page.frameId, worldName: WORLD })).executionContextId;
      if (this.page === page) await this.send(page.tabId, 'Runtime.evaluate', { expression: `yuanCursor.${what}`, contextId: page.world });
    } catch { /* 见上 */ } finally { this.busy = false; }
  }

  private send<T>(tabId: number, method: string, params?: object): Promise<T> { return this.link.call<T>('debugger.sendCommand', { tabId }, method, params); }
}
