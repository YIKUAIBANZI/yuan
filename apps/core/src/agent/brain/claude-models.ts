import type { BrainModel } from './types.ts';

/** 官方推荐的装法（code.claude.com/docs/en/setup）：不用先有 npm。 */
export const INSTALL_CLAUDE = 'curl -fsSL https://claude.ai/install.sh | bash';

// 名字照 CLI 报的写：别名（opus、sonnet）指向哪一代由主人装的这份 CLI 定，实测它报的就是真跑的那个。
// 「默认」那行的名字里没有型号，型号写在说明开头（「Opus 5.6 · …」）。
export function claudeLabel(id: string, name: string, description?: string | null): string {
  if (id !== 'default') return name;
  const model = /^[A-Z][a-z]+ [\d.]+/.exec(description ?? '')?.[0];
  return model ? `默认（${model}）` : '默认';
}

export class ClaudeModels {
  private saved?: { at: number; list: BrainModel[] };
  private retryAt = 0;
  private pending?: Promise<BrainModel[]>;
  private readonly load: () => Promise<BrainModel[]>;
  constructor(load: () => Promise<BrainModel[]>) { this.load = load; }
  clear(): void { this.saved = undefined; this.pending = undefined; this.retryAt = 0; }
  list(): Promise<BrainModel[]> {
    if (this.saved && (Date.now() < this.retryAt || Date.now() - this.saved.at < 10 * 60_000)) return Promise.resolve(this.saved.list);
    return this.refresh().then(list => list.length ? list : this.saved?.list ?? [], error => {
      if (this.saved) return this.saved.list;
      throw error;
    });
  }
  refresh(): Promise<BrainModel[]> {
    if (this.pending) return this.pending;
    const request = this.load().then(list => {
      if (this.pending !== request) return [];
      if (list.length) this.saved = { at: Date.now(), list };
      else this.retryAt = Date.now() + 60_000;
      return list;
    }, error => {
      if (this.pending === request) this.retryAt = Date.now() + 60_000;
      throw error;
    }).finally(() => { if (this.pending === request) this.pending = undefined; });
    this.pending = request;
    return request;
  }
}
