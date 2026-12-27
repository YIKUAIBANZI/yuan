// 主人在模型页加的 API 模型：配置在账本 brain_models，密钥在钥匙串。id 就是它在先后次序里的名字。
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { BrainId, CustomModel } from '@yuan/shared';
import type { ModelKeys } from '../../secrets.ts';
import type { ModelSpec } from '../model.ts';

export type StoredModel = CustomModel & { id: `api-${string}` };
type Row = Omit<StoredModel, 'full_url'> & { full_url: number };

export const isCustom = (id: BrainId): id is `api-${string}` => id.startsWith('api-');
export const specOf = (m: StoredModel): ModelSpec => ({ provider: m.id, api: m.api, baseUrl: m.url, model: m.model, maxTokens: m.max_tokens, fullUrl: m.full_url });
/** 显示名空着就用模型 ID。 */
export const labelOf = (m: Pick<CustomModel, 'label' | 'model'>): string => m.label || m.model;

const fromRow = ({ full_url, ...r }: Row): StoredModel => ({ ...r, full_url: full_url === 1 });
const COLUMNS = 'id, api, url, full_url, model, label, max_tokens';

export class CustomModels {
  readonly keys: ModelKeys;
  private readonly db: Database.Database;
  constructor(db: Database.Database, keys: ModelKeys) { this.db = db; this.keys = keys; }

  list(): StoredModel[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM brain_models ORDER BY created_at, id`).all() as Row[]).map(fromRow);
  }
  get(id: string): StoredModel | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM brain_models WHERE id = ?`).get(id) as Row | undefined;
    return row && fromRow(row);
  }
  /** 新加的排在先后次序最后：不抢现在在答话的那家。 */
  async add(m: CustomModel, key: string): Promise<StoredModel> {
    const id = `api-${randomBytes(4).toString('hex')}` as const;
    // 先存钥匙串：没存上就不留一条拿不到密钥的模型。
    await this.keys.set(id, key);
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO brain_models(id, api, url, full_url, model, label, max_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, m.api, m.url, m.full_url ? 1 : 0, m.model, m.label, m.max_tokens, new Date().toISOString());
      this.db.prepare('INSERT INTO brain_order(brain, position) VALUES (?, (SELECT COALESCE(MAX(position), -1) + 1 FROM brain_order))').run(id);
    })();
    return { id, ...m };
  }
  /** key 不给就留着钥匙串里那把。 */
  async update(id: string, m: CustomModel, key?: string): Promise<void> {
    if (key !== undefined) await this.keys.set(id, key);
    this.db.prepare('UPDATE brain_models SET api = ?, url = ?, full_url = ?, model = ?, label = ?, max_tokens = ? WHERE id = ?')
      .run(m.api, m.url, m.full_url ? 1 : 0, m.model, m.label, m.max_tokens, id);
  }
  async remove(id: string): Promise<void> {
    this.db.transaction(() => {
      for (const table of ['brain_models WHERE id', 'brain_order WHERE brain', 'brain_picks WHERE brain']) this.db.prepare(`DELETE FROM ${table} = ?`).run(id);
    })();
    await this.keys.delete(id);
  }
}
