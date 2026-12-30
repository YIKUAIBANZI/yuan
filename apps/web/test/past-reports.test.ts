import { describe, expect, it } from 'vitest';
import type { InboxItem } from '@yuan/shared';
import { liveReports, openChoices, pastRuns, runLabel, runTime, sameAsk } from '../src/past-reports.ts';

type Kind = 'progress' | 'waiting' | 'choice';
const said = (id: string, kind: Kind, ...about: string[]) => ({ event_id: id, report_about: about.map(t => ({ id: t, kind })) });
/** 在等主人的那种。 */
const report = (id: string, ...about: string[]) => said(id, 'waiting', ...about);
const word = (id: string) => ({ event_id: id });
const pending = (...ids: string[]) => ids.map(id => ({ id }));
const going = (...ids: string[]) => ids.map(id => ({ id, ticket_status: 'running' as const }));
const over = (...ids: string[]) => ids.map(id => ({ id, ticket_status: 'ended' as const }));
const all = going('a', 'b', 'c');
const live = (messages: Parameters<typeof liveReports>[0], waiting: string[], tasks: Parameters<typeof liveReports>[1] = all) => [...liveReports(messages, tasks, pending(...waiting))].sort();
const none = () => false;
const only = (...ids: string[]) => (m: { event_id: string }) => ids.includes(m.event_id);
const groups = (runs: Map<string, { event_id: string }[]>) => [...runs.values()].map(run => run.map(m => m.event_id));

describe('哪几句还作数', () => {
  it('票在等主人：只有说到它的最后一句作数', () => {
    expect(live([report('1', 'a'), report('2', 'a'), report('3', 'a')], ['a'])).toEqual(['3']);
  });

  it('票不在等主人：问过的一句都不作数', () => {
    expect(live([report('1', 'a'), report('2', 'a')], [])).toEqual([]);
  });

  it('各张票各算各的最后一句', () => {
    expect(live([report('1', 'a'), report('2', 'b'), report('3', 'c')], ['a', 'b'])).toEqual(['1', '2']);
  });

  it('一句说几张票：里面有一张在等，且这句是它的最后一次提起，就作数', () => {
    expect(live([report('1', 'a', 'b'), report('2', 'b')], ['a', 'b'])).toEqual(['1', '2']);
    expect(live([report('1', 'a', 'b'), report('2', 'b')], ['b'])).toEqual(['2']);
  });

  it('两张在等的票最后都落在同一句上，只算一句', () => {
    expect(live([report('1', 'a', 'b')], ['a', 'b'])).toEqual(['1']);
  });

  it('后面不是中途汇报的话不顶掉它', () => {
    expect(live([report('1', 'a'), word('2')], ['a'])).toEqual(['1']);
  });

  it('做完一步的：不用等主人，票没结束就留说到它的最后一句；结束了、票不在手上就都不留', () => {
    const steps = [1, 2, 3, 4, 5].map(n => said(String(n), 'progress', 'a'));
    expect(live(steps, [])).toEqual(['5']);
    expect(live(steps, [], over('a'))).toEqual([]);
    expect(live(steps, [], [])).toEqual([]);
  });

  it('进展后面又问了话：进展被顶掉；问完接着干，新进展顶掉问话', () => {
    expect(live([said('1', 'progress', 'a'), report('2', 'a')], ['a'])).toEqual(['2']);
    expect(live([report('1', 'a'), said('2', 'progress', 'a')], ['a'])).toEqual(['2']);
  });

  it('先做了再说一声的：票没结束就一直留，多条都留，不顶掉别的句子，也不被顶掉', () => {
    const talk = [said('1', 'choice', 'a'), said('2', 'progress', 'a'), said('3', 'choice', 'a'), report('4', 'b'), said('5', 'choice', 'b')];
    expect(live(talk, ['b'])).toEqual(['1', '2', '3', '4', '5']);
    expect(live(talk, ['b'], [...over('a'), ...going('b')])).toEqual(['4', '5']);
  });
});

describe('先做了再说一声的还能不能改', () => {
  const two = '「下载页」：先定了 2 处。\n- 收起。\n- 费用放后面。\n接着往下做。\n[[改成全部展开]] [[费用提到最前]]';
  const talk = [{ ...said('1', 'choice', 'a'), text: two }, { ...said('2', 'choice', 'a'), text: '「下载页」：按时间排。\n[[改成按名称]]' }, { ...said('3', 'progress', 'a'), text: '做完一步。\n[[好]]' }];
  const reply = (to: string, text: string) => ({ event_id: `me-${text}`, reply_to: to, text: `\n> 下载页：先定了 2 处。\n\n${text}` });
  const open = (messages: Parameters<typeof openChoices>[0], tasks: Parameters<typeof openChoices>[1] = all, sending: Parameters<typeof openChoices>[2] = []) => [...openChoices(messages, tasks, sending)];

  it('票没结束、没回过的能改；别的汇报不算', () => {
    expect(open(talk)).toEqual([['1', ['改成全部展开', '费用提到最前']], ['2', ['改成按名称']]]);
    expect(open(talk, over('a'))).toEqual([]);
  });

  it('点过一处只收那一处（正在发的也算），两处都点过就没了', () => {
    const left = (...args: Parameters<typeof open>) => open(...args)[0]?.[1];
    expect(left([...talk, reply('1', '改成全部展开')])).toEqual(['费用提到最前']);
    expect(left(talk, all, [{ replyTo: '1', text: reply('1', '费用提到最前').text }])).toEqual(['改成全部展开']);
    expect(left([...talk, reply('1', '改成全部展开'), reply('1', '费用提到最前')])).toEqual([]);
  });

  it('自己打字回了那一句：全收，别的句子不受影响', () => {
    expect(open([...talk, reply('1', '两处都先别动')])).toEqual([['1', []], ['2', ['改成按名称']]]);
    expect(open([...talk, reply('1', '改成全部展开'), reply('1', '算了')])[0]).toEqual(['1', []]);
  });
});

describe('输入框上方的卡和这句是不是同一问', () => {
  const card = (over: Partial<InboxItem> = {}): InboxItem => ({ id: 'q1', kind: 'question', ref_id: null, body: { question: '要改吗？' }, status: 'open', created_at: '2026-12-30T13:58:26.872Z', context: { ticket_id: 'a', task_title: '下载页', worker: null, worktree: null, branch: null }, ...over });
  const at = '2026-12-30T21:58:26+08:00';
  const same = (m: Parameters<typeof sameAsk>[0], c: InboxItem | undefined = card(), cards = c ? [c] : []) => sameAsk({ occurred_at: at, ...m }, c, cards);

  it('同一张票、提问在前（消息只精确到秒）：是', () => {
    expect(same(report('1', 'a'))).toBe(true);
  });

  it('别的票、说了几张票、说的是进展、后来又问的一条：都不是', () => {
    expect(same(report('1', 'b'))).toBe(false);
    expect(same(report('1', 'a', 'b'))).toBe(false);
    expect(same(said('1', 'progress', 'a'))).toBe(false);
    expect(same(report('1', 'a'), card({ created_at: '2026-12-30T14:10:00.000Z' }))).toBe(false);
  });

  it('卡收起了、卡要的是批准、票上还有别的在等：都不是', () => {
    expect(sameAsk({ ...report('1', 'a'), occurred_at: at }, undefined, [card()])).toBe(false);
    expect(same(report('1', 'a'), card({ kind: 'approval' }))).toBe(false);
    expect(same(report('1', 'a'), card(), [card(), card({ id: 'p1', kind: 'approval' })])).toBe(false);
  });
});

describe('过去了的怎么分组', () => {
  const live = new Set<string>();

  it('只有一句也成一组', () => {
    expect(groups(pastRuns([report('1', 'a')], live, none, none))).toEqual([['1']]);
  });

  it('挨着的并成一组，键是第一句；不同的票也并在一起', () => {
    const runs = pastRuns([report('1', 'a'), report('2', 'b'), report('3', 'a')], live, none, none);
    expect([...runs.keys()]).toEqual(['1']);
    expect(groups(runs)).toEqual([['1', '2', '3']]);
  });

  it('中间隔了主人的话就断开，主人的话不进组', () => {
    expect(groups(pastRuns([report('1', 'a'), report('2', 'a'), word('me'), report('3', 'a')], live, none, none))).toEqual([['1', '2'], ['3']]);
  });

  it('中间隔了一句还作数的也断开，那一句不进组', () => {
    expect(groups(pastRuns([report('1', 'a'), report('2', 'a'), report('3', 'a')], new Set(['2']), none, none))).toEqual([['1'], ['3']]);
  });

  it('某句上面画着别的东西：从它上面断开，它是下一组的头', () => {
    expect(groups(pastRuns([report('1', 'a'), report('2', 'a'), report('3', 'a')], live, only('2'), none))).toEqual([['1'], ['2', '3']]);
  });

  it('某句下面画着别的东西：它收尾，之后另起一组', () => {
    expect(groups(pastRuns([report('1', 'a'), report('2', 'a'), report('3', 'a')], live, none, only('2')))).toEqual([['1', '2'], ['3']]);
  });

  it('组头上面有东西不另外多出一组', () => {
    expect(groups(pastRuns([report('1', 'a'), report('2', 'a')], live, only('1'), none))).toEqual([['1', '2']]);
  });

  it('没有中途汇报就没有组', () => {
    expect(pastRuns([word('1'), word('2')], live, none, none).size).toBe(0);
  });
});

describe('那一行写什么', () => {
  const tasks = [{ id: 'a', title: '回归检查' }, { id: 'b', title: '整理下载目录' }];

  it('都说同一张票：带票名和条数', () => {
    expect(runLabel([report('1', 'a'), report('2', 'a')], tasks)).toEqual({ title: '回归检查', count: '2 条进展' });
  });

  it('涉及几张票：只说条数', () => {
    expect(runLabel([report('1', 'a'), report('2', 'b')], tasks)).toEqual({ title: null, count: '2 条任务进展' });
    expect(runLabel([report('1', 'a', 'b')], tasks)).toEqual({ title: null, count: '1 条任务进展' });
  });

  it('票不在手上：不编名字，只说条数', () => {
    expect(runLabel([report('1', 'gone'), report('2', 'gone')], tasks)).toEqual({ title: null, count: '2 条任务进展' });
  });
});

describe('展开后每句的时间', () => {
  const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).toISOString();
  const now = new Date(2026, 11, 30, 18, 0);

  it('和第一句同一天只写几点几分', () => {
    expect(runTime(at(2026, 12, 29, 9, 5), at(2026, 12, 29, 0, 1), now)).toBe('09:05');
  });

  it('跨了天带上日期；落在今天写「今天」', () => {
    expect(runTime(at(2026, 12, 29, 0, 10), at(2026, 12, 28, 23, 50), now)).toBe('12月29日 00:10');
    expect(runTime(at(2026, 12, 30, 8, 0), at(2026, 12, 29, 23, 0), now)).toBe('今天 08:00');
  });
});
