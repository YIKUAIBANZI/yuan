// core 里按间隔跑的活都登记在这里：起、停、出错记日志只这一处，一拍出错接着跑下一拍。
export type Job = {
  everyMs: number;
  /** 回 Promise 的活，上一拍没做完时这一拍跳过。 */
  run: () => unknown;
  /** 登记时先跑一拍。 */
  now?: boolean;
  /** 不因为它还挂着就让进程留着。 */
  unref?: boolean;
  /** 日志不是默认的「<名字>_failed + 错误原文」时给。 */
  failed?: (error: unknown) => void;
};

export class Timers {
  private readonly log: (type: string, text: string) => void;
  private readonly handles: ReturnType<typeof setInterval>[] = [];
  private readonly running = new Map<string, Promise<unknown>>();
  constructor(log: (type: string, text: string) => void) { this.log = log; }

  /** 跑一件事，出错记日志、不往外抛；一拍里互不相干的几步各包一次。 */
  attempt(name: string, run: () => unknown, failed?: Job['failed']): unknown {
    const fail = failed ?? ((error: unknown) => this.log(`${name}_failed`, error instanceof Error ? error.message : String(error)));
    try {
      const out = run();
      return out instanceof Promise ? out.catch(fail) : out;
    } catch (error) { fail(error); return undefined; }
  }

  start(name: string, { everyMs, run, now, unref, failed }: Job): void {
    const tick = () => {
      if (this.running.has(name)) return;
      const out = this.attempt(name, run, failed);
      if (out instanceof Promise) this.running.set(name, out.finally(() => this.running.delete(name)));
    };
    if (now) tick();
    const handle = setInterval(tick, everyMs);
    if (unref) handle.unref();
    this.handles.push(handle);
  }

  /** 这项活正在跑的那一拍；没有就是 undefined。 */
  settled(name: string): Promise<unknown> | undefined { return this.running.get(name); }

  /** 不再起新的一拍；正在跑的要等就用 settled。 */
  stop(): void { for (const handle of this.handles) clearInterval(handle); }
}
