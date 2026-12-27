import { describe, expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { askedQuote, ownerAsked } from '../src/policy/asked.ts';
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
});
