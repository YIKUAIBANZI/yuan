import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { everyOne, explore, forAll, product } from './kit.ts';

test('随机的收缩到最小例子', async () => {
  await expect(forAll((d) => d.list((x) => x.int(0, 100), 0, 20), (l) => { if (l.some((n) => n >= 17)) throw new Error('太大'); })).rejects.toThrow(/\[\n 17\n\]/);
  await forAll((d) => d.text(['a', '你'], 5), (s) => { expect(s.length).toBeLessThanOrEqual(5); });
});
test('穷举走遍整个定义域', () => {
  const seen: string[] = [];
  expect(everyOne(product([1, 2], ['a', 'b', 'c']), ([n, s]) => { seen.push(`${n}${s}`); })).toBe(6);
  expect(new Set(seen).size).toBe(6);
  expect(() => everyOne([1, 2, 3], (n) => { expect(n).toBeLessThan(3); })).toThrow(/反例：3/);
});
test('状态搜索找得到最短之外的违例，也能证明走遍了', () => {
  const db = new Database(':memory:'); db.exec('CREATE TABLE s(n INTEGER); INSERT INTO s VALUES(0)');
  const n = () => db.prepare('SELECT n FROM s').pluck().get() as number;
  const ops = { up: () => { if (n() >= 3) throw new Error('到顶'); db.exec('UPDATE s SET n=n+1'); }, zero: () => { db.exec('UPDATE s SET n=0'); } };
  expect(explore(db, { ops, key: () => String(n()), invariant: () => { expect(n()).toBeLessThanOrEqual(3); }, depth: 6 }).states).toBe(4);
  expect(n()).toBe(0);
  expect(() => explore(db, { ops, key: () => String(n()), invariant: () => { expect(n()).toBeLessThan(3); }, depth: 6 })).toThrow(/up → up → up/);
});
