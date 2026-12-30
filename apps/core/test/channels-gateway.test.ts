import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChannelId, Effect } from '@yuan/shared';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { createGateway } from '../src/channels/gateway.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import { createSender } from '../src/channels/sender.ts';
import { listSys } from '../src/channels/sys.ts';
import type { ChannelAdapter, ChannelSink, Incoming, OutPart, OutTarget } from '../src/channels/types.ts';
import { addApproval } from '../src/ledger/inbox.ts';
import { Ledger } from '../src/ledger/db.ts';
import { yuanFixture } from './agent-helpers.ts';
import { until } from './fakes/fake-sink.ts';

type Stub = ChannelAdapter & { sink?: ChannelSink; sent: { to: OutTarget; part: OutPart }[]; reacted: { id: string; emoji: string }[]; fail: boolean; failReact: boolean };
function stub(id: ChannelId, binding: 'code' | 'scan'): Stub {
  const a: Stub = {
    id, binding, sent: [], reacted: [], fail: false, failReact: false,
    async start(sink) { a.sink = sink; sink.setState({ state: 'connected' }); },
    async stop() {},
    async react(_to, id, emoji) { if (a.failReact) throw new Error('REACTION_INVALID'); a.reacted.push({ id, emoji }); },
    async send(to, part) { if (a.fail) throw new Error(`${id} down`); a.sent.push({ to, part }); },
  };
  return a;
}

function rig(transcribe?: (path: string) => Promise<string>) {
  const f = yuanFixture();
  const tg = stub('telegram', 'code');
  const wx = stub('weixin', 'scan'); delete wx.react;
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => tg, () => wx], emit: (e) => f.events.push(e), log: () => undefined });
  const decided: string[] = [];
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: (e) => f.events.push(e), manager, onDecided: (id) => decided.push(id), ...(transcribe && { transcribe }) });
  manager.start(receive);
  const msg = (via: ChannelId, text: string, o: Partial<Incoming> = {}): Incoming =>
    ({ channel: via, platformMsgId: `m-${Math.random()}`, sender: 'owner', senderLabel: 'ow…er', chatId: 'chat-1', text, files: [], ...o });
  const inbound = () => (f.ledger.db.prepare("SELECT via,platform_msg_id,body AS text FROM inbound WHERE source='chat' ORDER BY rowid").all() as { via: string; platform_msg_id: string; text: string }[]);
  const replyTexts = () => f.sends().filter(s => !s.proactive).map(s => s.text);
  return { ...f, tg, wx, manager, receive, msg, inbound, replyTexts, decided };
}

function ticket(f: ReturnType<typeof rig>, id: string, title: string) {
  f.ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, title, '目标', 'waiting_user', '{}', 'now', 'now');
}

describe('网关', () => {
  it('Telegram 未绑定：不理陌生人；发对码就绑上并直接回执；之后只认这个号', async () => {
    const r = rig();
    await until(() => r.manager.view('telegram').state === 'needs_binding');
    const code = r.manager.bindCode('telegram') ?? '';
    expect(code).toMatch(/^\d{6}$/);
    await r.receive(r.msg('telegram', '你好'));
    await r.receive(r.msg('telegram', '000000'.replace(/./g, (_, i) => String((Number(code[i]) + 1) % 10))));
    expect(r.tg.sent).toEqual([]);
    await r.receive(r.msg('telegram', code));
    expect(r.tg.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '绑好了。以后只认这个号。' }]);
    expect(r.manager.view('telegram')).toMatchObject({ state: 'connected', owner: 'ow…er' });
    await r.receive(r.msg('telegram', '我是别人', { sender: 'stranger' }));
    expect(r.inbound()).toEqual([]);
  });

  it('认主人：没绑定谁都不是；绑定后只有主人那个号是', async () => {
    const r = rig();
    await until(() => r.tg.sink !== undefined);
    const isOwner = (id: string) => r.tg.sink?.isOwner(id);
    expect(isOwner('owner')).toBe(false);
    r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    expect([isOwner('owner'), isOwner('stranger')]).toEqual([true, false]);
  });

  it('主人的话落盘带渠道和平台消息号；平台重推同一条只处理一次', async () => {
    const r = rig();
    r.manager.bind('weixin', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    const m = r.msg('weixin', '帮我看看', { platformMsgId: 'wx-1', contextToken: 'ctx-1' });
    await r.receive(m);
    await r.receive(m);
    expect(r.inbound()).toEqual([{ via: 'weixin', platform_msg_id: 'wx-1', text: '帮我看看' }]);
    expect(r.manager.target('weixin')).toEqual({ chatId: 'chat-1', contextToken: 'ctx-1' });
  });

  it('批/拒：多个待批要带码；带码批、拒落账；码不对、批过了都有固定回话；陌生人说了不算', async () => {
    const r = rig();
    r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    await r.receive(r.msg('telegram', '在吗'));
    await until(() => r.ends.length === 1);
    const before = r.replyTexts().length;
    ticket(r, 'tkt-a', '修登录'); ticket(r, 'tkt-b', '发版');
    addApproval(r.ledger, 'tkt-a', 'steer_action', { text: '推送到 main', categories: ['push'] });
    addApproval(r.ledger, 'tkt-b', 'steer_action', { text: '发布到 npm', categories: ['publish'] });
    const asks = r.sends().filter(s => s.op.startsWith('approval-ask:'));
    expect(asks.map(s => s.via)).toEqual(['telegram', 'telegram']);
    const [a = '', b = ''] = asks.map(s => /回「批 ([A-Z]\d)」/.exec(s.text)?.[1] ?? '');
    expect(asks[0]?.text).toContain('任务：修登录');

    await r.receive(r.msg('telegram', `批 ${a}`, { sender: 'stranger' }));
    await r.receive(r.msg('telegram', '批'));
    await r.receive(r.msg('telegram', `拒 ${b}`));
    await r.receive(r.msg('telegram', `批 ${a.toLowerCase()}`));
    await r.receive(r.msg('telegram', `批 ${a}`));
    // 码是随机的，挑一个肯定没发出去的。
    const none = ['Z9', 'Y8', 'X7'].find(c => c !== a && c !== b) ?? '';
    await r.receive(r.msg('telegram', `批 ${none}`));
    await r.receive(r.msg('telegram', '批'));

    const status = (t: string) => (r.ledger.db.prepare('SELECT status FROM approvals WHERE ticket_id=?').get(t) as { status: string }).status;
    expect(status('tkt-a')).toBe('approved');
    expect(status('tkt-b')).toBe('denied');
    expect(r.decided).toEqual(['tkt-b', 'tkt-a']);
    const replies = r.replyTexts().slice(before);
    expect(replies[0]).toMatch(new RegExp(`^有 2 个在等：${a} .*「修登录」，${b} .*「发版」。带上码再回。$`));
    expect(replies.slice(1)).toEqual([`${b} 拒了，没发。`, `${a} 批了，在推。`, `${a} 已经批过了。`, `没有 ${none} 这个码，现在没有待批的。`, '现在没有待批的。']);
  });

  describe('前台权限卡和工人审批共用短码', () => {
    // 码是随机的；把工人那张改成和前台同一个码，模拟「码被复用」。
    function shared() {
      const r = rig();
      r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
      const permits = new BrainPermits(r.ledger);
      const receive = createGateway({ ledger: r.ledger, writer: r.writer, yuan: r.yuan, emit: () => undefined, manager: r.manager, onDecided: (id) => r.decided.push(id), permits });
      const ask = () => permits.approve({ brain: 'claude', channel: 'telegram', turnId: 'turn-1', tool: 'Bash', detail: 'ls' }, new AbortController().signal);
      const code = () => permits.pending()[0]?.short_code ?? '';
      const workerCard = (code: string) => {
        ticket(r, 'tkt-w', '修登录');
        addApproval(r.ledger, 'tkt-w', 'steer_action', { text: '推送到 main', categories: ['push'] });
        r.ledger.db.prepare("UPDATE approvals SET short_code=? WHERE ticket_id='tkt-w'").run(code);
      };
      const workerStatus = () => (r.ledger.db.prepare("SELECT status FROM approvals WHERE ticket_id='tkt-w'").get() as { status: string }).status;
      return { ...r, permits, receive, ask, code, workerCard, workerStatus };
    }

    it('前台那张已经结束、同码有工人的卡在等：批的是工人那张，不回过期', async () => {
      const r = shared();
      const answer = r.ask();
      const code = r.code();
      r.permits.decide(r.permits.pending()[0]?.id ?? '', 'approve', 'chat:telegram');
      await answer;
      r.workerCard(code);
      const before = r.replyTexts().length;
      await r.receive(r.msg('telegram', `批 ${code}`));
      expect(r.workerStatus()).toBe('approved');
      expect(r.decided).toEqual(['tkt-w']);
      expect(r.replyTexts().slice(before)).toEqual([`${code} 批了，在推。`]);
    });

    it('前台那张还在等：同码也先批前台的，工人的卡不动', async () => {
      const r = shared();
      const answer = r.ask();
      const code = r.code();
      r.workerCard(code);
      await r.receive(r.msg('telegram', `批 ${code}`));
      expect(await answer).toMatchObject({ allow: true });
      expect(r.workerStatus()).toBe('pending');
      expect(r.decided).toEqual([]);
    });

    it('两件活的工人同时等批跑命令：只回「批」列出各是哪个任务；带码批的算在那个任务头上', async () => {
      const r = shared();
      ticket(r, 'tkt-a', '修登录'); ticket(r, 'tkt-b', '写周报');
      const ask = (ticketId: string) => r.permits.approve({ brain: 'claude', channel: 'telegram', turnId: null, ticketId, tool: 'Bash', detail: 'rm x' }, new AbortController().signal);
      const [, second] = [ask('tkt-a'), ask('tkt-b')];
      const [a = '', b = ''] = r.permits.pending().map(p => p.short_code);
      const before = r.replyTexts().length;
      await r.receive(r.msg('telegram', '批'));
      await r.receive(r.msg('telegram', `批 ${b}`));
      expect(r.replyTexts().slice(before)).toEqual([`有 2 个在等：${a} 跑命令「修登录」，${b} 跑命令「写周报」。带上码再回。`, `${b} 批了。`]);
      expect(await second).toMatchObject({ allow: true });
      expect(r.decided).toEqual(['tkt-b']);
      expect(r.permits.pending().map(p => p.short_code)).toEqual([a]);
    });
  });

  it('语音条：转出来的字替掉「[语音]」占位写进原话，文件行照留；带字说明的保留原话；转不了说原因；别的文件不转', async () => {
    const heard: string[] = [];
    const r = rig(async (path) => {
      heard.push(path);
      if (path.endsWith('bad.ogg')) throw new Error('这台 Mac 不支持中文本机听写');
      return path.endsWith('quiet.opus') ? '' : '帮我看看接口有没有问题，然后把结果发给我';
    });
    r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    // 文件要真在盘上：落盘时登记进 inbound_files 要读大小。
    const dir = mkdtempSync(join(tmpdir(), 'yuan-gw-voice-'));
    const at = (name: string) => { const path = join(dir, name); writeFileSync(path, 'x'); return path; };
    const [v1, v2, png, bad, quiet] = [at('voice-1.ogg'), at('voice-2.m4a'), at('图.png'), at('bad.ogg'), at('quiet.opus')];
    await r.receive(r.msg('telegram', '[语音]', { files: [v1] }));
    await r.receive(r.msg('telegram', '看这个', { files: [v2, png] }));
    await r.receive(r.msg('telegram', '[语音]', { files: [bad] }));
    await r.receive(r.msg('telegram', '[语音]', { files: [quiet] }));
    expect(heard).toEqual([v1, v2, bad, quiet]);
    expect(r.inbound().map(m => m.text)).toEqual([
      `[语音] 帮我看看接口有没有问题，然后把结果发给我\n[收到文件] ${v1}`,
      `看这个\n[语音] 帮我看看接口有没有问题，然后把结果发给我\n[收到文件] ${v2}\n[收到文件] ${png}`,
      `[语音没转成字：这台 Mac 不支持中文本机听写]\n[收到文件] ${bad}`,
      `[语音，没听出字]\n[收到文件] ${quiet}`,
    ]);
  });

  it('停：空闲时由代码直接回', async () => {
    const r = rig();
    r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    await r.receive(r.msg('telegram', '停'));
    expect(r.replyTexts()).toEqual(['现在没在干活。']);
  });
});

describe('发送器', () => {
  const effect = (payload: object, attempts = 1): Effect => ({ id: 'e1', op_id: 'op-1', kind: 'channel_send', payload: JSON.stringify(payload), status: 'inflight', attempts, next_at: null, result: null, created_at: 'now' });

  async function ready() {
    const r = rig();
    r.manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'tg-chat' });
    r.manager.bind('weixin', { id: 'owner', label: 'ow…er', chatId: 'wx-chat', contextToken: 'ctx-9' });
    await until(() => r.manager.connected('telegram') && r.manager.connected('weixin'));
    const send = createSender({ ledger: r.ledger, manager: r.manager, emit: (e) => r.events.push(e), log: () => undefined });
    return { ...r, send };
  }

  it('主动消息发不出去换最近的另一个渠道，看板记一行灰字', async () => {
    const r = await ready();
    r.wx.fail = true;
    expect(await r.send(effect({ via: 'weixin', text: '早', files: [], proactive: true, turn_id: 't1' }))).toEqual({ sent_via: 'telegram' });
    expect(r.tg.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '早' }]);
    expect(listSys(r.ledger, undefined).map(l => l.text)).toEqual(['微信没发出去，改发 Telegram']);
  });

  it('回复不换渠道：发不出去交给 outbox 重试，最后一次还不行就只留在看板', async () => {
    const r = await ready();
    r.wx.fail = true;
    const p = { via: 'weixin', text: '好', files: [], proactive: false, turn_id: 't1' };
    await expect(r.send(effect(p))).rejects.toThrow('哪个渠道都没发出去');
    expect(r.tg.sent).toEqual([]);
    expect(await r.send(effect(p, 5))).toEqual({ sent_via: null });
    expect(listSys(r.ledger, undefined).map(l => l.text)).toEqual(['哪个渠道都没发出去，只在这里']);
  });

  it('微信带 context_token 发；文件换成 Mac 上的路径', async () => {
    const r = await ready();
    const path = join(r.dataDir, '报告.pdf'); writeFileSync(path, Buffer.alloc(2048));
    await r.send(effect({ via: 'weixin', text: '做好了', files: [path], proactive: false, turn_id: 't1' }));
    expect(r.wx.sent).toHaveLength(1);
    expect(r.wx.sent[0]?.to).toEqual({ chatId: 'wx-chat', contextToken: 'ctx-9' });
    const text = (r.wx.sent[0]?.part as { text: string }).text;
    expect(text).toContain('做好了');
    expect(text).toContain('报告.pdf（2 KB）');
    expect(text).toContain('微信里发不了文件');
  });
  it('选项行不发 [[ ]]：Telegram 和微信都改成末尾几行「· 选项」', async () => {
    const r = await ready();
    const p = { text: '要订吗？\n[[订]] [[先放着]]', files: [], proactive: false, turn_id: 't1' };
    await r.send(effect({ ...p, via: 'telegram' }));
    await r.send(effect({ ...p, via: 'weixin' }));
    for (const a of [r.tg, r.wx]) {
      const text = (a.sent[0]?.part as { text: string }).text;
      expect(text).not.toContain('[[');
      expect(text).toContain('要订吗？');
      expect(text.endsWith('· 订\n· 先放着')).toBe(true);
    }
  });

  it('带文件说明时选项排在说明后面；没有选项行的话和从前一样', async () => {
    const r = await ready();
    const path = join(r.dataDir, '报告.pdf'); writeFileSync(path, Buffer.alloc(2048));
    await r.send(effect({ via: 'weixin', text: '做好了，要发给他吗？\n[[发]] [[不发]]', files: [path], proactive: false, turn_id: 't1' }));
    const text = (r.wx.sent[0]?.part as { text: string }).text;
    expect(text.indexOf('报告.pdf')).toBeGreaterThan(-1);
    expect(text.indexOf('报告.pdf')).toBeLessThan(text.indexOf('· 发'));
    expect(text.endsWith('· 发\n· 不发')).toBe(true);
    await r.send(effect({ via: 'telegram', text: '就一句话', files: [], proactive: false, turn_id: 't1' }));
    expect(r.tg.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '就一句话' }]);
  });

  async function reactRig(via: 'telegram' | 'weixin') {
    const r = await ready();
    await r.receive(r.msg(via, '在吗', { platformMsgId: 'p-77' }));
    const id = (r.ledger.db.prepare("SELECT id FROM inbound WHERE source='chat' ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
    const p = { via, text: '👍', files: [], proactive: false, turn_id: 't1', react_to: id };
    return { ...r, p };
  }

  it('回应：Telegram 在来话上点表情，不再发文字', async () => {
    const r = await reactRig('telegram');
    await r.send(effect(r.p));
    expect(r.tg.reacted).toEqual([{ id: 'p-77', emoji: '👍' }]);
    expect(r.tg.sent).toEqual([]);
  });

  it('回应：微信没有这个口子，表情当文字发', async () => {
    const r = await reactRig('weixin');
    await r.send(effect(r.p));
    expect(r.wx.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '👍' }]);
  });

  it('回应：平台拒了就改发文字，不丢', async () => {
    const r = await reactRig('telegram');
    r.tg.failReact = true;
    await r.send(effect(r.p));
    expect(r.tg.reacted).toEqual([]);
    expect(r.tg.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '👍' }]);
  });

  it('回应：来话在别的渠道，表情当文字发', async () => {
    const r = await reactRig('weixin');
    await r.send(effect({ ...r.p, via: 'telegram' }));
    expect(r.tg.reacted).toEqual([]);
    expect(r.tg.sent.map(s => s.part)).toEqual([{ kind: 'text', text: '👍' }]);
  });
});

describe('渠道管理', () => {
  it('刚起就停：适配器在账本关掉之后才报起不来，不抛、不留未处理的错', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-ch-'));
    const ledger = new Ledger(dataDir);
    let fail: (e: Error) => void = () => {};
    const late: ChannelAdapter = { id: 'telegram', binding: 'code', start: () => new Promise((_, reject) => { fail = reject; }), async stop() {}, async send() {} };
    const logged: string[] = [];
    const manager = new ChannelManager({ ledger, dataDir, factories: [() => late], emit: () => undefined, log: (t) => logged.push(t) });
    const unhandled: unknown[] = []; const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    manager.start(async () => {});
    await manager.stop(); ledger.close();
    fail(new Error('已停止'));
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
    expect(logged).toEqual(['telegram 起不来：已停止']);
  });
});
