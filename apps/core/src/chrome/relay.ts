// 把主人 Chrome 里的一页当成一台浏览器接给 Playwright：它连上来看到的只有「当前这一页」，别的标签页它不知道有。
// 换页就断开这条线，Playwright 下次用时重连，看到的就是新的那页；不用拿标签页的下标去猜是哪一页。
// CDP 怎么转照 Playwright 的 cdpRelay / browserModel（Apache-2.0，见 THIRD_PARTY_NOTICES.md）。
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Hand } from './hand.ts';
import type { Link } from './link.ts';

type Source = { tabId?: number; sessionId?: string };
type Message = { id: number; sessionId?: string; method: string; params?: Record<string, unknown> };
type Page = { tabId: number; info: { targetId: string }; frames: Set<string> };

const SESSION = 'page';

export class Relay {
  private readonly link: Pick<Link, 'call'>;
  private readonly hand: Pick<Hand, 'take' | 'stay' | 'move' | 'leave'>;
  private server: WebSocketServer | undefined;
  private client: WebSocket | undefined;
  private page: Page | undefined;
  private readonly input = new Set<Promise<unknown>>();
  /** 每条会话最近一次问框架的那句，见 run。 */
  private readonly trees = new Map<string, Promise<unknown>>();
  constructor(link: Pick<Link, 'call'>, hand: Relay['hand']) { this.link = link; this.hand = hand; }

  get tabId(): number | undefined { return this.page?.tabId; }

  /** 只听本机的随机端口，路径带一次性口令；回给 Playwright 连的地址。 */
  async listen(): Promise<string> {
    this.server?.close();
    const path = `/${randomUUID()}`;
    const server = this.server = new WebSocketServer({ host: '127.0.0.1', port: 0, path });
    server.on('connection', (ws) => {
      this.client?.close();
      this.client = ws;
      ws.on('message', (data) => void this.answer(ws, JSON.parse(String(data)) as Message));
    });
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  }

  async show(tabId: number): Promise<void> {
    if (this.page?.tabId === tabId) return;
    await this.drop();
    await this.link.call('debugger.attach', { tabId });
    const { targetInfo } = await this.link.call<{ targetInfo: Page['info'] }>('debugger.sendCommand', { tabId }, 'Target.getTargetInfo');
    // 页在后台时 Chrome 不画它，点击和截图会一直等；让它当自己在最前。
    await this.link.call('debugger.sendCommand', { tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    this.trees.clear();
    this.page = { tabId, info: targetInfo, frames: new Set() };
    await this.hand.take(tabId, targetInfo.targetId);
  }

  /** 放开当前这页；已经关掉的页放不放都一样。 */
  async drop(): Promise<void> {
    this.hand.leave(true);
    const tabId = this.forget();
    if (tabId !== undefined) await this.link.call('debugger.detach', { tabId }).catch(() => undefined);
  }

  /** 页没了，或主人叫停了：这头不用再去放。 */
  forget(): number | undefined {
    this.hand.leave(false);
    const tabId = this.page?.tabId;
    this.page = undefined;
    this.client?.close();
    this.client = undefined;
    return tabId;
  }

  /** 正在投的点击、按键都有回音了。 */
  async idle(): Promise<void> { await Promise.allSettled(this.input); }

  event(source: Source, method: string, params: Record<string, unknown> = {}): void {
    const page = this.page;
    if (!page || source.tabId !== page.tabId) return;
    // 刚翻过来的页上还没有光标，不等下一声。
    if (method === 'Page.domContentEventFired') this.hand.stay();
    const frame = params.sessionId;
    if (typeof frame === 'string') { if (method === 'Target.attachedToTarget') page.frames.add(frame); else if (method === 'Target.detachedFromTarget') page.frames.delete(frame); }
    this.send({ sessionId: source.sessionId ?? SESSION, method, params });
  }

  close(): void { this.forget(); this.server?.close(); }

  private send(message: object): void { this.client?.send(JSON.stringify(message)); }

  private async answer(ws: WebSocket, m: Message): Promise<void> {
    const reply = await this.run(m).then((result) => ({ result: result ?? {} }), (e: Error) => ({ error: { message: e.message } }));
    ws.send(JSON.stringify({ id: m.id, ...(m.sessionId && { sessionId: m.sessionId }), ...reply }));
  }

  private async run({ sessionId, method, params }: Message): Promise<unknown> {
    const page = this.page;
    if (!page) throw new Error('现在没有接着哪一页');
    if (!sessionId) switch (method) {
      case 'Browser.getVersion': return { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' };
      case 'Target.setAutoAttach':
        this.send({ method: 'Target.attachedToTarget', params: { sessionId: SESSION, targetInfo: { ...page.info, attached: true }, waitingForDebugger: false } });
        return {};
      case 'Browser.setDownloadBehavior': case 'Browser.close': return {};
    }
    switch (method) {
      case 'Target.getTargetInfo': return { targetInfo: page.info };
      // 开页、关页、切到最前都归 desk 管：Playwright 自己来的话会抢到主人眼前，也不进组。
      case 'Page.bringToFront': return {};
      case 'Target.createTarget': case 'Target.closeTarget': throw new Error('标签页由 open_tab、use_tab 开和换');
    }
    const session = sessionId ?? SESSION;
    // Chrome 给扩展的回话和事件走两条路，事件会抢先。Playwright 得先拿到有哪些框架，才认得「环境建好了」那批通知，
    // 认不得就丢掉，下一次点或填一直等到超时；那批通知是这句引出来的，所以它要排在框架的回话后面。
    if (method === 'Runtime.enable') await this.trees.get(session);
    const frame = session === SESSION ? {} : { sessionId: session };
    const sent = this.link.call('debugger.sendCommand', { tabId: page.tabId, ...frame }, method, params);
    if (method === 'Page.getFrameTree') this.trees.set(session, sent);
    // 坐标都是整页的，点在嵌进来的框架里也对得上。
    if (method === 'Input.dispatchMouseEvent' && params?.type !== 'mouseReleased') this.hand.move(Number(params?.x), Number(params?.y), params?.type === 'mousePressed');
    if (method.startsWith('Input.')) { this.input.add(sent); void sent.catch(() => undefined).then(() => this.input.delete(sent)); }
    return sent;
  }
}
