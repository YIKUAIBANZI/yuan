import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
const scopedIds = new AsyncLocalStorage<(prefix: string) => string>();
// 评测录制与回放使用同一组引用；仅影响显式进入的异步作用域。
export function withIdFactory<T>(factory: (prefix: string) => string, run: () => T): T { return scopedIds.run(factory, run); }
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// 时间前缀 + 80 位随机数；无外部依赖，不包含个人信息。
export function newId(prefix: string): string {
  const factory = scopedIds.getStore(); if (factory) return factory(prefix);
  let time = BigInt(Date.now());
  let head = '';
  for (let i = 0; i < 10; i++) { head = alphabet[Number(time & 31n)] + head; time >>= 5n; }
  let value = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let tail = '';
  for (let i = 0; i < 16; i++) { tail = alphabet[Number(value & 31n)] + tail; value >>= 5n; }
  return `${prefix}-${head}${tail}`;
}
