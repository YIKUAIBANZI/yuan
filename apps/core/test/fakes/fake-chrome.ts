// 假扩展：照 apps/chrome/worker.js 那张 calls 表，在内存里维护窗口、标签页、标签组；能报标签页和调试器的事件。
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { ChromeDesk } from '../../src/chrome/desk.ts';
import { EXTENSION_ID } from '../../src/chrome/link.ts';
import { present, waitFor } from '../helpers.ts';

export type FakeTab = { id: number; windowId: number; groupId: number; active: boolean; title: string; url: string; discarded?: boolean; lastAccessed: number; width: number; height: number };
// 各方法的参数形状不一样，这里并在一起，省得每一支各转一次。
type Args = [number & number[] & { active?: boolean; lastFocusedWindow?: boolean; windowId?: number; url: string; tabId: number; tabIds: number[]; groupId?: number; createProperties: { windowId: number } }, string & { active?: boolean; url?: string; title?: string; color?: string }];
type Group = { id: number; windowId: number; title?: string; color?: string };
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

export class FakeChrome {
  readonly tabs = new Map<number, FakeTab>();
  readonly groups = new Map<number, Group>();
  readonly windows = new Set<number>();
  readonly calls: { method: string; params: unknown[] }[] = [];
  readonly attached = new Set<number>();
  focused = 0;
  /** 要晚点回的调用（扩展方法或 CDP 命令）：回一个 promise，落定了才回话。 */
  hold: ((method: string) => Promise<void> | undefined) | undefined;
  /** 对面把线关了时给的理由。 */
  closed: Promise<string> | undefined;
  private ws: WebSocket | undefined;
  private last = 100;

  /** 主人自己开着的一页；不给 windowId 就放进第一扇窗。 */
  seed(url: string, more: Partial<FakeTab> = {}): FakeTab {
    const id = ++this.last;
    const windowId = more.windowId ?? [...this.windows][0] ?? 1;
    this.windows.add(windowId);
    this.focused ||= windowId;
    const tab: FakeTab = { id, windowId, groupId: -1, active: ![...this.tabs.values()].some((t) => t.windowId === windowId && t.active), title: `页 ${id}`, url, lastAccessed: id, width: more.discarded ? 0 : 1280, height: more.discarded ? 0 : 800, ...more };
    this.tabs.set(id, tab);
    return tab;
  }

  group(title: string, ...tabs: FakeTab[]): void {
    const id = ++this.last;
    this.groups.set(id, { id, windowId: present(tabs[0]).windowId, title });
    for (const t of tabs) t.groupId = id;
  }

  /** 主人把组拆了：编号作废。 */
  dissolve(groupId: number): void {
    this.groups.delete(groupId);
    for (const t of this.tabs.values()) if (t.groupId === groupId) t.groupId = -1;
  }

  async connect(url: string, origin = EXTENSION_ORIGIN): Promise<void> {
    const ws = new WebSocket(url, { origin });
    ws.on('message', async (data) => {
      const { id, method, params } = JSON.parse(String(data)) as { id?: number; method: string; params: unknown[] };
      if (id === undefined) return;
      this.calls.push({ method, params });
      await this.hold?.(method);
      try { ws.send(JSON.stringify({ id, result: await this.run(method, params as Args) })); }
      catch (e) { ws.send(JSON.stringify({ id, error: (e as Error).message })); }
    });
    // 监听要先挂：core 一接上就发调用，等 open 之后再挂会漏掉。
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    this.ws = ws;
    this.closed = new Promise((resolve) => ws.once('close', (_code, reason) => resolve(String(reason))));
  }

  disconnect(): void { this.ws?.close(); }

  emit(method: string, ...params: unknown[]): void { present(this.ws).send(JSON.stringify({ method, params })); }

  /** 报过的事件对面都处理完了才回：同一条线上 ping 排在它们后面。 */
  flush(): Promise<void> { const ws = present(this.ws); return new Promise((resolve) => { ws.once('pong', () => resolve()); ws.ping(); }); }

  /** 主人（或别的什么）开出一页并切过去。 */
  spawn(url: string, windowId = this.focused): FakeTab {
    const tab = this.seed(url, { windowId, active: false });
    this.activate(tab.id, false);
    this.emit('tabs.onCreated', tab);
    this.emit('tabs.onActivated', { tabId: tab.id, windowId });
    return tab;
  }

  /** from 这页里点链接弹出新页：先报 Page.windowOpen，再建页抢到最前。 */
  popup(from: number, url: string): FakeTab {
    this.emit('debugger.onEvent', { tabId: from }, 'Page.windowOpen', { url });
    return this.spawn(url, present(this.tabs.get(from)).windowId);
  }

  activate(id: number, report = true): void {
    const tab = present(this.tabs.get(id));
    for (const t of this.tabs.values()) if (t.windowId === tab.windowId) t.active = t.id === id;
    if (report) this.emit('tabs.onActivated', { tabId: id, windowId: tab.windowId });
  }

  of(method: string): unknown[][] { return this.calls.filter((c) => c.method === method).map((c) => c.params); }

  private tab(id: number): FakeTab {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`No tab with id: ${id}`);
    return tab;
  }

  private async run(method: string, [a, b]: Args): Promise<unknown> {
    switch (method) {
      case 'tabs.query':
        if (a.lastFocusedWindow && !this.windows.size) throw new Error('No current window');
        return [...this.tabs.values()].filter((t) => (!a.active || t.active) && (!a.lastFocusedWindow || t.windowId === this.focused) && (a.windowId === undefined || t.windowId === a.windowId));
      case 'tabs.get': return this.tab(a);
      case 'tabs.create': {
        if (!this.windows.size) throw new Error('No current window');
        const tab = this.seed(a.url, { windowId: this.focused, active: false });
        this.emit('tabs.onCreated', tab);
        if (a.active !== false) this.activate(tab.id);
        return tab;
      }
      case 'tabs.update': if (b.url) this.tab(a).url = b.url; if (b.active) this.activate(a); return this.tab(a);
      // 叫醒了但还没露过面，大小仍是 0。
      case 'tabs.reload': this.tab(a).discarded = false; return null;
      case 'tabs.remove':
        for (const id of a) { this.tab(id); this.tabs.delete(id); this.emit('tabs.onRemoved', id); }
        // 真 Chrome 关掉最后一页会连窗口带 Profile 一起卸掉，扩展的线跟着断。
        if (!this.tabs.size) this.disconnect();
        return null;
      case 'tabs.group': {
        const ids = a.tabIds;
        let id = a.groupId;
        if (id === undefined) { id = ++this.last; this.groups.set(id, { id, windowId: a.createProperties.windowId }); }
        else if (!this.groups.has(id)) throw new Error(`No group with id: ${id}`);
        for (const t of ids) this.tab(t).groupId = id;
        return id;
      }
      case 'tabs.ungroup': for (const id of a) this.tab(id).groupId = -1; return null;
      case 'tabGroups.query':
        if (!this.windows.size) throw new Error('No current window');
        return [...this.groups.values()];
      case 'tabGroups.update': Object.assign(present(this.groups.get(a)), b); return this.groups.get(a);
      case 'windows.getAll': return [...this.windows].map((id) => ({ id }));
      case 'windows.create': {
        const windowId = ++this.last;
        this.windows.add(windowId);
        this.focused = windowId;
        return { id: windowId, tabs: [this.seed(a.url, { windowId })] };
      }
      case 'debugger.attach': this.tab(a.tabId); this.attached.add(a.tabId); return null;
      case 'debugger.detach': this.attached.delete(a.tabId); return null;
      case 'debugger.sendCommand': {
        await this.hold?.(b);
        if (b === 'Target.getTargetInfo') return { targetInfo: { targetId: `target-${a.tabId}`, type: 'page', url: this.tab(a.tabId).url } };
        return {};
      }
      default: throw new Error(`扩展没有 ${method}`);
    }
  }
}

/** 真的 ChromeDesk 挂在临时端口上；connect: false 时扩展先不连。 */
export async function startDesk(cleanups: (() => unknown)[], connect = true) {
  const desk = new ChromeDesk();
  const server = createServer();
  desk.lines.mount(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/chrome`;
  const chrome = new FakeChrome();
  cleanups.push(() => { chrome.disconnect(); desk.close(); server.close(); });
  const plug = async () => { await chrome.connect(url); await waitFor(() => desk.connected); };
  if (connect) await plug();
  return { desk, chrome, url, plug };
}
