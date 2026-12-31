// yuan chat 终端界面：主人按键以后屏幕上看见什么、core 收到什么。
import { setImmediate as tick } from 'node:timers/promises';
import { visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ago, approval, ended, fakeCore, KEY, question, said, startChat, task } from './chat-fake.ts';
import { waitFor } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function boot(prepare: (core: Awaited<ReturnType<typeof fakeCore>>) => void = () => {}) {
  const core = await fakeCore();
  prepare(core);
  return { core, ...await startChat(core, cleanups) };
}
type Chat = Awaited<ReturnType<typeof boot>>;

/** @ 列表里的行：编号、名字、有没有选中。 */
const listed = (t: Chat) => t.lines().flatMap((line) => {
  const m = /^([❯ ]) (\d+) +(\S+)/.exec(line);
  return m ? [{ n: Number(m[2]), name: m[3], on: m[1] === '❯' }] : [];
});
const chosen = (t: Chat) => listed(t).find(r => r.on)?.name;
/** 任务框里选中的那一行。 */
const marked = (t: Chat) => t.lines().find(l => l.startsWith('│ ❯')) ?? '';
/** 往下走到写着这几个字的那一行。 */
function pick(t: Chat, label: string): void {
  for (let i = 0; i < 12; i++) {
    t.key(KEY.down);
    if (marked(t).includes(label)) return;
  }
  throw new Error(`没有「${label}」：\n${t.screen()}`);
}
/** 输入框上沿写的去向。 */
const border = (t: Chat) => {
  const lines = t.lines(); const input = lines.findLastIndex(l => l.startsWith('❯'));
  return lines.slice(0, input).findLast(l => l.startsWith('──')) ?? '';
};
const paths = (t: Chat) => t.core.posts.map(p => p.path);

const tasks = () => [
  task('t1', '修复会话列表排序', { progress: { done: 4, total: 6 } }),
  task('t2', '清理旧接口', { ticket_status: 'waiting_user', status: 'running', controls: ['switch', 'stop'] }),
  ended('t3', '写版本说明'),
  ended('t4', '换掉终端头像', { accepted_at: ago(0) }),
  ended('t5', '接入搜索', { status: 'failed', outcome: 'failed' }),
];
const withTasks = () => boot(({ state }) => { state.tasks = tasks(); state.inbox = [approval('t2', '清理旧接口')]; });
/** Tab 打开列表，点进写着这个名字的那件。 */
function open(t: Chat, title: string): void {
  t.key(KEY.tab);
  if (!marked(t).includes(title)) pick(t, title);
  t.key(KEY.enter);
}

describe('@ 切换器', () => {
  it('编号照看板左栏从上往下：元、上区、下区，旁聊跟在上级后面；过滤以后编号不变', async () => {
    const t = await boot();
    await t.type('@');
    expect(listed(t).map(r => `${r.n} ${r.name}`)).toEqual(['1 元', '2 整理照片', '3 设计', '4 配色再想想', '5 运营', '6 改滚动']);
    await t.type('配');
    expect(listed(t).map(r => `${r.n} ${r.name}`)).toEqual(['4 配色再想想']);
  });

  it('只打 @：默认是第一个不是眼前的；换过以后是上一个对话', async () => {
    const t = await boot();
    await t.type('@');
    expect(chosen(t)).toBe('整理照片');
    t.key(KEY.esc);
    await t.go(3);
    await t.go(5);
    await t.type('@');
    expect(chosen(t)).toBe('设计');
  });

  it('@2 回车直达第二个', async () => {
    const t = await boot(({ state }) => { state.messages.m1 = [said('h1', '照片归好了三百张', ago(5))]; });
    await t.go(2);
    expect(t.session.conv).toBe('m1');
    await t.see('照片归好了三百张');
    expect(t.screen()).toContain('── 整理照片 ─');
    expect(t.core.posts.filter(p => p.path === '/api/messages')).toEqual([]);
  });

  it('工人行回车或 Tab 补成 @名字，bot 行 Tab 一样；元那行按 Tab 不动', async () => {
    const t = await boot();
    for (const press of [KEY.enter, KEY.tab]) {
      await t.type('@codex'); t.key(press);
      expect(t.prompt.getText()).toBe('@codex ');
      t.key(KEY.ctrlC);
    }
    await t.type('@3'); t.key(KEY.tab);
    expect(t.prompt.getText()).toBe('@设计 ');
    t.key(KEY.ctrlC);
    await t.type('@1'); t.key(KEY.tab);
    expect(t.prompt.getText()).toBe('@1');
    expect(t.session.conv).toBe('main');
    expect(t.core.posts).toEqual([]);
  });

  it('打了几个字：对话和工人放一起比，选最像的，@cod 是 Codex 不是和 Claude Code 的那条对话', async () => {
    const t = await boot();
    await t.type('@cod'); t.key(KEY.enter);
    expect(t.prompt.getText()).toBe('@codex ');
    expect(t.session.conv).toBe('main');
    t.key(KEY.ctrlC);
    await t.type('@设'); t.key(KEY.enter);
    await waitFor(() => t.session.conv === 'b1');
  });

  it('只有 @ 和几个字、谁都对不上时，回车不当成一句话发出去', async () => {
    const t = await boot();
    await t.submit('@zzz');
    expect(t.prompt.getText()).toBe('@zzz');
    expect(t.core.posts).toEqual([]);
  });

  it('Shift+Tab 来回切，草稿各留各的；用来切换的 @ 字符不算草稿', async () => {
    const t = await boot();
    await t.go(3);
    await t.type('给设计的半句');
    t.key(KEY.shiftTab);
    expect(t.session.conv).toBe('main');
    // 去设计时打的 @3 没有留下来。
    expect(t.prompt.getText()).toBe('');
    await t.type('给元的半句');
    t.key(KEY.shiftTab);
    expect(t.session.conv).toBe('b1');
    expect(t.prompt.getText()).toBe('给设计的半句');
    t.key(KEY.shiftTab);
    expect(t.session.conv).toBe('main');
    expect(t.prompt.getText()).toBe('给元的半句');
    // 列表开着时按 Shift+Tab 走开：那几个字是拿来找对话的，回来不该还在。
    t.key(KEY.ctrlC);
    await t.type('@运');
    t.key(KEY.shiftTab);
    t.key(KEY.shiftTab);
    expect(t.session.conv).toBe('main');
    expect(t.prompt.getText()).toBe('');
  });
});

describe('派活', () => {
  it('输入框上沿写「派给 某某」，发完还在当前对话', async () => {
    const t = await boot();
    await t.type('@codex sol medium 跑一遍测试');
    expect(border(t)).toContain('派给 Codex · gpt-6.1-sol · medium');
    await waitFor(() => !t.prompt.isShowingAutocomplete());
    t.key(KEY.enter);
    await waitFor(() => t.core.posts.length === 1);
    expect(t.core.posts[0]).toMatchObject({ path: '/api/messages', body: { text: '@codex sol medium 跑一遍测试' } });
    expect(t.core.posts[0]?.body).not.toHaveProperty('conv');
    expect(t.session.conv).toBe('main');
    expect(border(t)).not.toContain('派给');
  });
});

describe('任务列表', () => {
  it('空输入按 Tab 开关；按组摆、写状态词，默认选中第一行', async () => {
    const t = await withTasks();
    t.key(KEY.tab);
    const shown = t.screen();
    const at = (text: string) => shown.indexOf(`│ ${text}`);
    expect(at('待处理')).toBeGreaterThan(-1);
    expect(at('进行中')).toBeGreaterThan(at('待处理'));
    expect(at('今天')).toBeGreaterThan(at('进行中'));
    const rowOf = (title: string) => t.lines().find(l => l.startsWith('│') && l.includes(title)) ?? '';
    expect(rowOf('清理旧接口')).toContain('请求推送代码');
    expect(rowOf('写版本说明')).toContain('已交付');
    expect(rowOf('换掉终端头像')).toContain('已完成');
    expect(rowOf('接入搜索')).toContain('任务失败');
    expect(marked(t)).toContain('清理旧接口');
    t.key(KEY.tab);
    expect(t.screen()).not.toContain('╭─ 任务');
  });

  it('任务更新、上面插进一件新的以后，选中的还是同一件', async () => {
    const t = await withTasks();
    t.key(KEY.tab);
    pick(t, '修复会话列表排序');
    t.core.push('task.updated', task('t9', '刚派出去的新活', { started_at: ago(0) }));
    await t.see('刚派出去的新活');
    expect(t.lines().findIndex(l => l.includes('刚派出去的新活'))).toBeLessThan(t.lines().findIndex(l => l.startsWith('│ ❯')));
    expect(marked(t)).toContain('修复会话列表排序');
  });

  it('进详情后没选动作，回车什么也不发；选了暂停发到这件任务的 pause', async () => {
    const t = await withTasks();
    open(t, '修复会话列表排序');
    await t.see('╭─ ◐ 修复会话列表排序');
    expect(marked(t)).toBe('');
    t.key(KEY.enter);
    // 挑一个排在后面的动作发出去：刚才那下回车要是动了什么，会排在它前头。
    pick(t, '停止任务');
    t.key(KEY.enter);
    await t.see('修复会话列表排序 · 停止任务 · 收到');
    pick(t, '暂停');
    t.key(KEY.enter);
    await t.see('修复会话列表排序 · 暂停 · 收到');
    expect(paths(t)).toEqual(['/api/tasks/t1/cancel', '/api/tasks/t1/pause']);
  });

  it('标记为已完成：先领确认令牌，再带着它打过去', async () => {
    const t = await withTasks();
    open(t, '写版本说明');
    pick(t, '标记为已完成');
    t.key(KEY.enter);
    await t.see('写版本说明 · 标记为已完成 · 收到');
    expect(t.core.posts).toEqual([
      { path: '/api/privileged/nonces', body: { card_kind: 'accepted', card_id: 't3' } },
      { path: '/api/privileged/tasks/t3/accepted', body: { nonce: 'n-1', confirm_method: 'session_nonce' } },
    ]);
  });

  it('补充说明：上沿写去向，回车发给这件任务', async () => {
    const t = await withTasks();
    open(t, '修复会话列表排序');
    pick(t, '补充说明');
    t.key(KEY.enter);
    expect(border(t)).toContain('补充说明 · 修复会话列表排序');
    await t.submit('固定的那几条别动');
    await waitFor(() => t.core.posts.length === 1);
    expect(t.core.posts[0]).toEqual({ path: '/api/tasks/t1/steer', body: { text: '固定的那几条别动' } });
    expect(border(t)).not.toContain('补充说明');
  });

  it('core 不答应：动作和补充说明都印原话，不说收到', async () => {
    const t = await boot(({ state }) => {
      state.tasks = tasks();
      state.refuse = { '/api/tasks/t1/pause': '这会儿停不下来', '/api/tasks/t1/steer': '这张票已经结束' };
    });
    open(t, '修复会话列表排序');
    pick(t, '暂停');
    t.key(KEY.enter);
    await t.see('暂停 · 409 这会儿停不下来');
    pick(t, '补充说明');
    t.key(KEY.enter);
    await t.submit('再改一下');
    await t.see('409 这张票已经结束');
    expect(t.screen()).not.toContain('收到');
  });
});

describe('工人提问的卡开着', () => {
  const asking = () => boot(({ state }) => {
    state.tasks = [task('t2', '清理旧接口', { ticket_status: 'waiting_user', status: 'running', waiting_on: 'question' })];
    state.inbox = [question('t2', '清理旧接口')];
  });

  it('在元这里打字是回答这张卡', async () => {
    const t = await asking();
    await t.see('旧接口要不要删？');
    await t.type('保留到月底');
    expect(border(t)).toContain('回答');
    t.key(KEY.enter);
    await waitFor(() => t.core.posts.length === 1);
    expect(t.core.posts[0]).toEqual({ path: '/api/inbox/q1/answer', body: { text: '保留到月底' } });
  });

  it('换到 bot 的对话里打字是说给那个 bot 听，不变成回答', async () => {
    const t = await asking();
    await t.see('旧接口要不要删？');
    await t.go(3);
    await t.type('封面用蓝底');
    expect(border(t)).toContain('设计');
    expect(border(t)).not.toContain('回答');
    t.key(KEY.enter);
    await waitFor(() => t.core.posts.length === 1);
    expect(t.core.posts[0]).toMatchObject({ path: '/api/messages', body: { text: '封面用蓝底', conv: 'b1' } });
  });

  it('点了工人名字的是派活，不当成回答', async () => {
    const t = await asking();
    await t.see('旧接口要不要删？');
    await t.submit('@codex 顺手看看');
    await waitFor(() => t.core.posts.length === 1);
    expect(t.core.posts[0]).toMatchObject({ path: '/api/messages', body: { text: '@codex 顺手看看' } });
  });
});

describe('收工', () => {
  /** 发一句话，元忙着的时候推来 during 里的事，然后闲下来，等收工那一拍过去。 */
  async function round(during: (t: Chat) => Promise<void>) {
    const t = await boot();
    const wrap = vi.spyOn(t.app, 'wrap');
    t.core.state.status.main = { state: 'work', doing: null, turn_id: null, tasks_running: 0 };
    await t.submit('在吗');
    await waitFor(() => t.core.posts.length === 1);
    await during(t);
    t.core.state.status.main = { state: 'idle', doing: null, turn_id: null, tasks_running: 0 };
    await waitFor(() => wrap.mock.calls.length === 1);
    return t;
  }

  it('只闲聊的一轮不印', async () => {
    const t = await round(async () => {});
    expect(t.screen()).not.toContain('收工');
  });

  it('出过任务的一轮印', async () => {
    const t = await round(async (chat) => {
      chat.core.push('task.updated', ended('t7', '整理笔记', { report_mode: 'mute' }));
      await waitFor(() => chat.session.tasks.has('t7'));
    });
    expect(t.screen()).toContain('收工 · ');
  });
});

describe('各种宽度', () => {
  const WIDTHS = [1, 5, 6, 20, 41, 42, 73, 74, 100, 140];
  const fits = (t: Chat, state: string) => {
    for (const width of WIDTHS) for (const line of t.lines(width)) {
      expect(visibleWidth(line), `${state}，宽 ${width}：${line}`).toBeLessThanOrEqual(width);
      expect(line, `${state}，宽 ${width}`).not.toContain('\n');
    }
  };
  const long = '把对话页的滚动改顺，顺便看看昨天那个 very-long-test-name 为什么红，别只改时限';

  it('开场带卡、对话、切换器、派活、任务列表和详情都没有一行超宽', async () => {
    const t = await boot(({ state }) => {
      state.tasks = [task('t0', long, { progress: { done: 1, total: 9 } }), ...tasks()];
      state.inbox = [approval('t2', long)];
      state.messages.b1 = [said('h1', long, ago(1500), true), said('h2', `${long}\n\n- **${long}**\n\n\`\`\`ts\nconst ${'x'.repeat(200)} = 1;\n\`\`\``, ago(2))];
    });
    await t.see('git push origin');
    fits(t, '开场带卡');
    await t.type('@'); fits(t, '切换器'); t.key(KEY.esc);
    await t.type(`@codex sol medium ${long}`); await tick(); fits(t, '派活'); t.key(KEY.ctrlC);
    t.key(KEY.tab); fits(t, '任务列表');
    pick(t, '修复会话列表排序'); t.key(KEY.enter); pick(t, '补充说明'); fits(t, '任务详情');
    t.key(KEY.enter); fits(t, '补充说明');
    t.key(KEY.esc);
    await t.go(3);
    await t.see('very-long-test-name');
    t.core.push('agent.status', { state: 'work', doing: long, turn_id: 'tu', tasks_running: 1, conv: 'b1' });
    t.core.push('agent.step', { id: 's1', turn_id: 'tu', seq: 1, tool: 'bash', verb: '跑', title: long, status: 'running', detail: '', started_at: '', ended_at: '', conv: 'b1' });
    await t.see('· 0 秒');
    fits(t, '在干活');
  });
});
