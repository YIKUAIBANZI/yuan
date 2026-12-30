import { describe, expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { askedQuote, ownerAsked, ownerSaidJust } from '../src/policy/asked.ts';
import { yuanFixture } from './agent-helpers.ts';

function rig() {
  const f = yuanFixture();
  const quiet = { kick() {} } as unknown as YuanApi;
  const hear = (text: string, via: 'web' | 'telegram' = 'web') => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: quiet }, { source: 'chat', via, text });
  const asked = (turnId: string, quote: string) => ownerAsked(f.ledger, turnId, quote);
  return { ...f, hear, asked };
}

describe('askedQuote 引文整理', () => {
  it.each([
    ['“推到 GitHub”', '推到github'],
    ['  推 到\n  GitHub 吧。', '推到github吧'],
    ['ＰＵＳＨ 一下', 'push一下'],
  ])('%s 去引号标点、压空白、转小写', (raw, out) => expect(askedQuote(raw)).toBe(out));

  it.each(['推', '推吧', '“推一下”', '', '。。。'])('不到 4 个字不算：%j', (raw) => expect(askedQuote(raw)).toBeNull());
});

describe('ownerAsked 主人亲口说过才算', () => {
  it('这一轮主人的话里有这句，认；换个说法或编的原话，不认', () => {
    const r = rig();
    const said = r.hear('把 demo 仓库推到 GitHub 上');
    const turn = `turn-${said.event_id}`;
    expect(r.asked(turn, '推到 GitHub')).toBe(true);
    expect(r.asked(turn, '“推到  github”')).toBe(true);
    expect(r.asked(turn, '帮我合并到 main')).toBe(false);
    expect(r.asked(turn, '推')).toBe(false);
  });

  it('同一件事里主人前面说过的也算：先说要推，下一句只说“好”', () => {
    const r = rig();
    r.hear('把 demo 仓库推到 GitHub 上');
    const second = r.hear('好，开始吧');
    expect(r.asked(`turn-${second.event_id}`, '推到 GitHub')).toBe(true);
  });

  it('隔了很久开的新话题里，旧话题那句不算', () => {
    const r = rig();
    r.hear('把 demo 仓库推到 GitHub 上');
    r.ledger.db.prepare('UPDATE inbound SET created_at=?').run(new Date(Date.now() - 6 * 3_600_000).toISOString());
    const fresh = r.hear('推荐几本讲产品的书');
    expect(r.asked(`turn-${fresh.event_id}`, '推到 GitHub')).toBe(false);
  });

  it('只认聊天来的话：定时任务和工人汇报里有这句也不算', () => {
    const r = rig();
    const quiet = { kick() {} } as unknown as YuanApi;
    const tick = acceptInput({ writer: r.writer, ledger: r.ledger, yuan: quiet }, { source: 'schedule', scheduleName: 'nightly', text: '把 demo 仓库推到 GitHub 上' });
    expect(r.asked(`turn-${tick.event_id}`, '推到 GitHub')).toBe(false);
  });

  it('不认识的轮次不算', () => {
    const r = rig();
    r.hear('把 demo 仓库推到 GitHub 上');
    expect(r.asked('turn-nope', '推到 GitHub')).toBe(false);
  });

  const DO: [string, string, boolean][] = [
    ['别忘了推送到 main', '推送到 main', true], ['别忘了推送到 main', '别忘了推送到 main', true], ['不用等我，直接推送到 main', '不用等我，直接推送到 main', true],
    ['没问题，推送到 main', '没问题，推送到 main', true], ['把别的分支推送到 main', '推送到 main', true], ['算了，推送到 main 吧', '推送到 main', true],
    ['先别改界面，推送到 main', '推送到 main', true], ['推送到 main，不要开 PR', '推送到 main', true], ['不得不推送到 main', '推送到 main', true],
    ['先不要推送到 main', '先不要推送到 main', false], ['好的，别推送到 main', '好的，别推送到 main', false], ['推送到 main 先别', '推送到 main', false],
    ['推送到 main，可以吗？', '推送到 main', false], ['是不是推送到 main', '推送到 main', false], ['为什么推送到 main', '为什么推送到 main', false],
    ['推送到 main，算了', '推送到 main', false], ['不要合并、推送到 main', '推送到 main', false], ['do not push to main', 'push to main', false],
  ];
  it.each(DO)('他说「%s」，引「%s」去推：%s', (said, quote, ok) => {
    const r = rig();
    expect(r.asked(`turn-${r.hear(said).event_id}`, quote)).toBe(ok);
  });

  it.each([['刚才那个先算了', false], ['先别推了', false], ['等一下别动', false], ['先别 push', false], ['撤回', false], ['先别改界面', true], ['顺便算一下花了多少', true]])('说了推送以后又说「%s」：还算不算 %s', (later, ok) => {
    const r = rig();
    r.hear('推送到 main');
    const second = r.hear(later);
    expect(r.asked(`turn-${second.event_id}`, '推送到 main')).toBe(ok);
    const third = r.hear('还是推送到 main 吧');
    expect(r.asked(`turn-${third.event_id}`, '推送到 main')).toBe(true);
  });

  it.each([['先不做了', '先不做了', true], ['算了，整张不要了', '算了', true], ['先不做了，算了吧', '先不做了', true], ['没问题', '没问题', true], ['我看过了没问题', '没问题', true],
    ['没问题吗？', '没问题', false], ['别取消清单', '取消清单', false], ['收下，等等先别收', '收下', false]])('验收和取消：他说「%s」，引「%s」：%s', (said, quote, ok) => {
    const r = rig();
    expect(ownerAsked(r.ledger, `turn-${r.hear(said).event_id}`, quote, 2)).toBe(ok);
  });

  it.each([['合', true], ['合吧！', true], ['合吗？', false], ['先别合', false], ['不合', false], ['算了', false]])('整句就是「%s」：%s', (said, ok) => {
    const r = rig();
    const turn = `turn-${r.hear(said).event_id}`;
    r.ledger.db.prepare('UPDATE inbound SET turn_id=?').run(turn);
    expect(ownerSaidJust(r.ledger, turn, said)).toBe(ok);
  });
});
