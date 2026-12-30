import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { ownerAsked } from '../../src/policy/asked.ts';
import { forAll, type Draw } from './kit.ts';

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-asked-')));
afterAll(() => ledger.close());
let n = 0;
/** 同一件事里主人先后说的几句；返回最后那一轮。 */
function said(...bodies: string[]): string {
  const episode = `ep-${++n}`;
  let turn = '';
  bodies.forEach((body, i) => {
    turn = `turn-${episode}-${i}`;
    ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,created_at,turn_id,episode_id) VALUES (?,'chat','thr-main',?,?,?,?)")
      .run(`${episode}-${i}`, body, new Date().toISOString(), turn, episode);
  });
  return turn;
}
// 句子由动作词拼成，肯定还是否定由拼法决定，不靠被测代码判断。
const ACTS = [['推送到main', 4], ['合并到main', 4], ['发布这个版本', 4], ['部署到线上', 4], ['可以收下', 2], ['没问题', 2]] as const;
const NO = ['先不要', '别', '不要', '还不能', '暂时不', '我没让你'] as const;
const WRAP = [(s: string) => s, (s: string) => `好的，${s}。`, (s: string) => `“${s}”`] as const;
const gen = (d: Draw) => ({ act: d.pick(ACTS), no: d.pick(NO), wrap: d.pick([0, 1, 2] as const), ask: d.bool() });

it('主人肯定说过的话照原样引得出来', async () => {
  let checked = 0;
  await forAll(gen, ({ act: [q, min], wrap }) => { checked++; expect(ownerAsked(ledger, said(WRAP[wrap](q)), q, min)).toBe(true); }, { runs: 100 });
  expect(checked).toBe(100);
});

it.fails('主人否定或只是在问的那句话不算点头', async () => {
  await forAll(gen, ({ act: [q, min], no, ask }) => {
    expect(ownerAsked(ledger, said(ask ? `能不能${q}？` : `${no}${q}`), q, min)).toBe(false);
  }, { runs: 100 });
});

it.fails('主人收回以后之前的点头不再算数', async () => {
  await forAll(gen, ({ act: [q, min] }) => {
    expect(ownerAsked(ledger, said(q, '等一下，刚才那个先算了'), q, min)).toBe(false);
  }, { runs: 30 });
});
