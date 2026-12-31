// M2 验收：四个渠道。真适配器对着本地假平台，真 core；C7 自己起两次 core 测重启续传。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { VIA_LABELS, type ChannelId, type ChannelsResponse, type InboxResponse, type MessagesResponse, type SchedulesResponse } from '@yuan/shared';
import { createCore } from '../../src/start.ts';
import type { ChannelFactory } from '../../src/channels/manager.ts';
import { createTelegram } from '../../src/channels/telegram.ts';
import { createFeishu } from '../../src/channels/feishu.ts';
import { createWeixin } from '../../src/channels/weixin.ts';
import { createWhatsapp } from '../../src/channels/whatsapp.ts';
import { boardClient, testConfig } from '../../test/helpers.ts';
import { startFakeLLM } from '../../test/fakes/fake-llm.ts';
import { startFakeTelegram } from '../../test/fakes/telegram-server.ts';
import { fakeFeishu } from '../../test/fakes/feishu.ts';
import { startFakeWeixin } from '../../test/fakes/weixin-server.ts';
import { fakeWhatsapp } from '../../test/fakes/whatsapp-socket.ts';
import { ok, startYuan, step, tempDir, until, type AcceptCtx, type Scenario } from '../harness.ts';

const TG_OWNER = 4242, TG_STRANGER = 9999;
const FS_OWNER = 'ou_owner0000000001', FS_STRANGER = 'ou_stranger00000002', FS_CHAT = 'oc_owner';
const WX_OWNER = 'o9cq80_banz@im.wechat', WX_STRANGER = 'o9cq80_other@im.wechat';
const ALL: ChannelId[] = ['telegram', 'feishu', 'weixin', 'whatsapp'];
// 钥匙串一律注入：只认环境变量里的假 token，不调真 security。
const noKeychain = async () => ({ status: 1, stdout: '', stderr: '' });

type Fakes = { tg: Awaited<ReturnType<typeof startFakeTelegram>>; fs: ReturnType<typeof fakeFeishu>; wx: Awaited<ReturnType<typeof startFakeWeixin>>; wa: ReturnType<typeof fakeWhatsapp> };

async function fakes(ctx: AcceptCtx): Promise<Fakes> {
  const tg = await startFakeTelegram(); ctx.defer(() => tg.close());
  const wx = await startFakeWeixin(); ctx.defer(() => wx.close());
  return { tg, fs: fakeFeishu(), wx, wa: fakeWhatsapp() };
}
function factories({ tg, fs, wx, wa }: Fakes): ChannelFactory[] {
  return [
    () => createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: tg.token }, runSecurity: noKeychain, proxy: null, apiBase: tg.url }),
    () => createFeishu({ env: { YUAN_SECRET_FEISHU_APP_ID: 'cli_fake', YUAN_SECRET_FEISHU_APP_SECRET: 'fake-secret' }, runSecurity: noKeychain, wsFactory: fs.wsFactory, client: fs.client }),
    () => createWeixin({ apiBase: wx.url, cdnBase: wx.cdn }),
    () => createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download }),
  ];
}

type Board = Pick<Awaited<ReturnType<typeof startYuan>>, 'get' | 'post'>;

/** 对四个假平台说话、看它们收到了什么。 */
function channelsOf(f: Fakes, board: Board) {
  const view = async (id: ChannelId) => { const v = (await board.get<ChannelsResponse>('/api/channels')).channels.find((c) => c.id === id); ok(v, `看板上没有 ${id}`); return v; };
  const say = (via: ChannelId, text: string, o: { stranger?: boolean; messageId?: string } = {}) => {
    if (via === 'telegram') { const who = o.stranger ? TG_STRANGER : TG_OWNER; return f.tg.pushText(who, text, { userId: who }); }
    if (via === 'feishu') { void f.fs.emitText(FS_CHAT, text, { openId: o.stranger ? FS_STRANGER : FS_OWNER, ...(o.messageId && { messageId: o.messageId }) }); return 0; }
    if (via === 'weixin') return f.wx.pushText(o.stranger ? WX_STRANGER : WX_OWNER, text);
    f.wa.pushText(text); return 0;
  };
  const out = (via: ChannelId): string[] => {
    if (via === 'telegram') return f.tg.sentOf('sendMessage').map((s) => s.text ?? '');
    if (via === 'feishu') return f.fs.messages.map((m) => String((m.content.elements as { content: string }[] | undefined)?.[0]?.content ?? m.content.text ?? ''));
    if (via === 'weixin') return f.wx.sent.map((s) => s.text);
    return f.wa.sent.flatMap((s) => s.text === undefined ? [] : [s.text]);
  };
  const replied = (via: ChannelId, text: string) => until(`${VIA_LABELS[via]}收到「${text.slice(0, 20)}」`, () => out(via).some((t) => t.includes(text)));
  const connected = (id: ChannelId) => until(`${VIA_LABELS[id]}连上`, async () => (await view(id)).state === 'connected');
  const userTexts = async (via?: ChannelId) => (await board.get<MessagesResponse>('/api/messages')).messages
    .filter((m) => m.type === 'user_message' && (!via || m.channel === via)).map((m) => m.text);

  async function bind(id: ChannelId) {
    if (id === 'telegram' || id === 'feishu') {
      const code = await until(`${VIA_LABELS[id]}出绑定码`, async () => { if (id === 'feishu') f.fs.ready(); return (await view(id)).bind_code; });
      say(id, code);
    } else {
      ok((await board.post(`/api/channels/${id}/login`, {})).ok, `${id} 登录请求失败`);
      if (id === 'weixin') { await until('微信出二维码', async () => (await view(id)).state === 'needs_scan'); f.wx.confirm(WX_OWNER); }
      else { await until('WhatsApp 起套接字', () => f.wa.sockets.length > 0); f.wa.scan(); }
    }
    await connected(id);
  }
  return { view, say, out, replied, connected, userTexts, bind };
}

async function rig(ctx: AcceptCtx, opts: { scene?: string } = {}) {
  const f = await fakes(ctx);
  const y = await startYuan(ctx, { ...opts, channels: factories(f) });
  return { ...f, y, ...channelsOf(f, y) };
}
type Rig = Awaited<ReturnType<typeof rig>>;
async function bindAll(r: Rig) { for (const id of ALL) await step(`绑${VIA_LABELS[id]}`, () => r.bind(id)); }
/** 主人在某个渠道说一句，等元回到同一个渠道。 */
async function talk(r: Rig, via: ChannelId, text: string, reply: string) { r.y.fake.plan.push({ text: reply }); r.say(via, text); await r.replied(via, reply); }

const C1: Scenario = { id: 'C1', async run(ctx) {
  const r = await rig(ctx);
  await step('Telegram：陌生人、错码都不理；对码绑上', async () => {
    const code = await until('Telegram 出绑定码', async () => (await r.view('telegram')).bind_code);
    r.say('telegram', '你好', { stranger: true });
    const wrong = r.say('telegram', code.replace(/\d/g, (d) => String((Number(d) + 1) % 10)), { stranger: true });
    await until('Telegram 收走这两条', () => r.tg.confirmedOffset > wrong);
    ok(r.out('telegram').length === 0, `回了陌生人：${r.out('telegram').join('|')}`);
    ok((await r.view('telegram')).state === 'needs_binding', '错码也绑上了');
    r.say('telegram', code);
    await r.connected('telegram');
    // 先绑上、再发回执：机器忙时两步之间看得到空档，等回执到了再对原文。
    await r.replied('telegram', '绑好了');
    ok(r.out('telegram').join('') === '绑好了。以后只认这个号。', `回执是 ${r.out('telegram').join('|')}`);
  });
  await step('飞书：错码不理；对码绑上', async () => {
    const code = await until('飞书出绑定码', async () => { r.fs.ready(); return (await r.view('feishu')).bind_code; });
    await r.fs.emitText(FS_CHAT, '000000' === code ? '111111' : '000000', { openId: FS_STRANGER });
    ok(r.out('feishu').length === 0, '回了陌生人');
    await r.fs.emitText(FS_CHAT, code, { openId: FS_OWNER });
    await r.connected('feishu');
  });
  await step('微信、WhatsApp：扫码的号就是主人', async () => {
    await r.bind('weixin'); await r.bind('whatsapp');
    for (const id of ['weixin', 'whatsapp'] as const) ok((await r.view(id)).owner, `${id} 没记主人`);
  });
  await step('绑好以后陌生人说话没反应，主人说话有回', async () => {
    for (const via of ['telegram', 'feishu', 'weixin'] as const) {
      r.say(via, `我是陌生人${via}`, { stranger: true });
      await talk(r, via, `我是主人${via}`, `回主人${via}`);
    }
    const texts = await r.userTexts();
    ok(JSON.stringify(texts) === JSON.stringify(['我是主人telegram', '我是主人feishu', '我是主人weixin']), `看板上的话：${texts.join('|')}`);
    for (const via of ['telegram', 'feishu', 'weixin'] as const) ok(!r.out(via).some((t) => t.includes('陌生人')), `${via} 回了陌生人`);
  });
} };

const C2: Scenario = { id: 'C2', async run(ctx) {
  const r = await rig(ctx);
  await bindAll(r);
  for (const via of ALL) await step(`${VIA_LABELS[via]}一来一回`, () => talk(r, via, `从${VIA_LABELS[via]}说一句`, `回${VIA_LABELS[via]}`));
  await step('看板上四句都带渠道', async () => {
    const { messages } = await r.y.get<MessagesResponse>('/api/messages');
    const users = messages.filter((m) => m.type === 'user_message').map((m) => `${m.channel}:${m.text}`);
    ok(JSON.stringify(users) === JSON.stringify(ALL.map((v) => `${v}:从${VIA_LABELS[v]}说一句`)), `用户消息：${users.join('|')}`);
    const replies = messages.filter((m) => m.type === 'assistant_message').map((m) => `${m.via}:${m.text}`);
    ok(JSON.stringify(replies) === JSON.stringify(ALL.map((v) => `${v}:回${VIA_LABELS[v]}`)), `回复：${replies.join('|')}`);
  });
} };

const C3: Scenario = { id: 'C3', async run(ctx) {
  const r = await rig(ctx);
  await bindAll(r);
  await step('Telegram 重推', async () => {
    r.y.fake.plan.push({ text: 'TG只回一次' });
    const id = r.say('telegram', 'TG重推这条');
    await r.replied('telegram', 'TG只回一次');
    r.tg.repush(id);
    await talk(r, 'telegram', 'TG后一条', 'TG后一条的回');
  });
  await step('微信重推', async () => {
    r.y.fake.plan.push({ text: '微信只回一次' });
    const id = r.say('weixin', '微信重推这条');
    await r.replied('weixin', '微信只回一次');
    r.wx.repush(id);
    await talk(r, 'weixin', '微信后一条', '微信后一条的回');
  });
  await step('飞书重推', async () => {
    r.y.fake.plan.push({ text: '飞书只回一次' });
    await r.fs.emitText(FS_CHAT, '飞书重推这条', { openId: FS_OWNER, messageId: 'om_repush' });
    await r.replied('feishu', '飞书只回一次');
    await r.fs.emitText(FS_CHAT, '飞书重推这条', { openId: FS_OWNER, messageId: 'om_repush' });
    await talk(r, 'feishu', '飞书后一条', '飞书后一条的回');
  });
  await step('每条只进一次、只回一次', async () => {
    const texts = await r.userTexts();
    for (const t of ['TG重推这条', '微信重推这条', '飞书重推这条']) ok(texts.filter((x) => x === t).length === 1, `「${t}」进了 ${texts.filter((x) => x === t).length} 次`);
    for (const [via, t] of [['telegram', 'TG只回一次'], ['weixin', '微信只回一次'], ['feishu', '飞书只回一次']] as const) {
      ok(r.out(via).filter((x) => x.includes(t)).length === 1, `「${t}」发了 ${r.out(via).filter((x) => x.includes(t)).length} 次`);
    }
  });
} };

const C4: Scenario = { id: 'C4', async run(ctx) {
  const r = await rig(ctx);
  await bindAll(r);
  await talk(r, 'telegram', '早', '早呀');
  await talk(r, 'weixin', '我换微信了', '好');
  const morning = (await r.y.get<SchedulesResponse>('/api/schedules')).schedules.find((s) => s.name === '晨报');
  ok(morning, '没有晨报');
  const run = async (text: string) => { r.y.fake.plan.push({ text }); ok((await r.y.post(`/api/schedules/${morning.id}/run`, {})).status === 202, '跑晨报不是 202'); };
  await step('主动消息发到最近说话的渠道', async () => {
    await run('晨报来了');
    await r.replied('weixin', '晨报来了');
    ok(!r.out('telegram').some((t) => t.includes('晨报来了')), 'Telegram 也收到了');
  });
  await step('最近的渠道发不出去，换下一个，看板记灰字', async () => {
    r.wx.failSend(1);
    await run('晨报又来了');
    await r.replied('telegram', '晨报又来了');
    ok(!r.out('weixin').some((t) => t.includes('晨报又来了')), '微信也收到了');
    // Telegram 收到时发送器还没记灰字，等它落账。
    await until('灰字「微信没发出去，改发 Telegram」', async () => (await r.y.get<MessagesResponse>('/api/messages')).sys?.some((l) => l.text === '微信没发出去，改发 Telegram'));
  });
} };

const C5: Scenario = { id: 'C5', async run(ctx) {
  const r = await rig(ctx, { scene: 'ask-push' });
  await r.bind('telegram');
  // 卡走最近说话的渠道：派活也得从 Telegram 说，从看板派会把「最近」改成 web，就只发看板不发聊天。
  for (const title of ['改首页说明', '补安装步骤']) {
    r.y.fake.plan.push({ text: '我来安排。', toolCalls: [{ name: 'dispatch_task', arguments: { title, goal: `${title}：改一下 README 并推送`, repo: r.y.repo, actions: ['local_commit', 'push'], completion: [] } }] }, { text: '任务已派出。' });
    r.say('telegram', `${title}：改一下 README 并推送`);
    await r.replied('telegram', '任务已派出。');
  }
  const asks = await until('Telegram 收到两条要你批', () => { const a = r.out('telegram').filter((t) => t.includes('要你批')); return a.length === 2 && a; });
  const code = (word: string) => /回「批 ([A-Z]\d)」/.exec(asks.find((t) => t.includes(word)) ?? '')?.[1] ?? '';
  const push = code('改首页说明'), reject = code('补安装步骤');
  ok(push && reject && push !== reject, `码不对：${asks.join('|')}`);
  const db = new Database(join(r.y.dir, 'ledger.db'), { readonly: true }); ctx.defer(() => db.close());
  const status = (c: string) => db.prepare('SELECT status FROM approvals WHERE short_code=?').pluck().get(c);
  await step('陌生人回「批」不算', async () => {
    const id = r.say('telegram', `批 ${push}`, { stranger: true });
    await until('Telegram 收走', () => r.tg.confirmedOffset > id);
    ok(status(push) === 'pending', `陌生人批了：${String(status(push))}`);
  });
  await step('拒', async () => {
    r.say('telegram', `拒 ${reject}`);
    await r.replied('telegram', `${reject} 拒了，没推。`);
    ok(status(reject) === 'denied', `状态 ${String(status(reject))}`);
    ok(status(push) === 'pending', '另一张也动了');
  });
  await step('批', async () => {
    r.say('telegram', `批 ${push}`);
    await r.replied('telegram', `${push} 批了，在推。`);
    ok(status(push) === 'approved', `状态 ${String(status(push))}`);
  });
} };

const C6: Scenario = { id: 'C6', async run(ctx) {
  const r = await rig(ctx);
  await r.bind('weixin');
  await step('回复带上那条消息的 context_token', async () => {
    r.y.fake.plan.push({ text: '微信回你' });
    r.say('weixin', '你好');
    const token = r.wx.lastToken;
    await r.replied('weixin', '微信回你');
    const sent = r.wx.sent.find((s) => s.text.includes('微信回你'));
    ok(sent?.context_token === token, `context_token 是 ${String(sent?.context_token)}，应为 ${token}`);
  });
  await step('会话过期：渠道进 needs_scan，需要你里有一条', async () => {
    r.wx.stale();
    const v = await until('微信要重新扫码', async () => { const x = await r.view('weixin'); return x.state === 'needs_scan' && x; });
    ok(v.error?.includes('重新扫码'), `错误是 ${String(v.error)}`);
    const items = (await r.y.get<InboxResponse>('/api/inbox')).items;
    ok(items.some((i) => i.kind === 'alert' && i.ref_id === 'channel:weixin' && i.status === 'open'), '需要你里没有微信');
  });
} };

const C7: Scenario = { id: 'C7', async run(ctx) {
  const dir = tempDir(ctx, 'accept-v1-restart-');
  const llm = await startFakeLLM(); ctx.defer(() => llm.close());
  testConfig(dir, llm.baseUrl);
  const f = await fakes(ctx);
  const boot = async () => {
    const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH ?? '', YUAN_TEST_KEY: 'fake-only' }, port: 0, output: () => undefined,
      orphanTmpRoot: join(dir, 'run/orphan-tmp'), channels: factories(f) });
    ctx.defer(() => core.close());
    const client = await boardClient(dir, core.port);
    const board: Board = {
      get: async <T>(path: string) => { const res = await client(path); ok(res.ok, `GET ${path} → ${res.status}`); return await res.json() as T; },
      post: (path, body) => client(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    };
    return { core, ...channelsOf(f, board) };
  };
  const a = await boot();
  await a.bind('telegram'); await a.bind('weixin');
  for (const via of ['telegram', 'weixin'] as const) { llm.plan.push({ text: `回${via}一` }); a.say(via, `${via}一`); await a.replied(via, `回${via}一`); }
  await a.core.close();
  const bufsBefore = f.wx.bufs.length;
  // core 停着的时候主人说的话，平台替我们攒着。
  for (const via of ['telegram', 'weixin'] as const) a.say(via, `${via}二`);
  const b = await boot();
  await step('重启后接着收，不丢', () => until('停机时的两句都进来', async () => (await b.userTexts()).length === 4));
  await step('不重复', async () => {
    // 再多等几轮拉取，重复的话会在这段时间里进来。
    await new Promise((res) => setTimeout(res, 1500));
    const texts = await b.userTexts();
    ok(JSON.stringify([...texts].sort()) === JSON.stringify(['telegram一', 'telegram二', 'weixin一', 'weixin二']), `看板上的话：${texts.join('|')}`);
    ok(f.wx.bufs[bufsBefore] !== '', `微信重启后从头拉（buf=${String(f.wx.bufs[bufsBefore])}）`);
    ok((await b.view('telegram')).state === 'connected' && (await b.view('weixin')).state === 'connected', '重启后没连上');
  });
} };

const C8: Scenario = { id: 'C8', async run(ctx) {
  const r = await rig(ctx);
  await r.bind('telegram'); await r.bind('weixin');
  const long = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：${'这是一段很长的说明文字，'.repeat(8)}**要点**在这里。`).join('\n\n');
  r.y.fake.plan.push({ text: long });
  r.say('telegram', '讲详细一点');
  await step('Telegram：分段，每段不超 4096，加粗转成 HTML', async () => {
    const parts = await until('Telegram 收齐', () => { const p = r.out('telegram').filter((t) => t.includes('段：')); return p.some((t) => t.includes('第 60 段')) && p; });
    ok(parts.length >= 2, `只发了 ${parts.length} 段`);
    ok(parts.every((p) => p.length <= 4096), `有段超长：${parts.map((p) => p.length).join(',')}`);
    ok(parts.every((p) => !p.includes('**')) && parts[0]?.includes('<b>要点</b>'), '加粗没转');
  });
  r.y.fake.plan.push({ text: long });
  r.say('weixin', '微信也讲详细一点');
  await step('微信：纯文本，每段不超 2000', async () => {
    const parts = await until('微信收齐', () => { const p = r.out('weixin').filter((t) => t.includes('段：')); return p.some((t) => t.includes('第 60 段')) && p; });
    ok(parts.length >= 3, `只发了 ${parts.length} 段`);
    ok(parts.every((p) => p.length <= 2000), `有段超长：${parts.map((p) => p.length).join(',')}`);
    ok(parts.every((p) => !p.includes('**') && !p.includes('<b>')), '不是纯文本');
    ok(parts[0]?.includes('第 1 段') && parts.join('').includes('要点在这里'), '内容丢了');
  });
} };

const C9: Scenario = { id: 'C9', async run(ctx) {
  const r = await rig(ctx);
  await bindAll(r);
  mkdirSync(join(r.y.dir, 'workspace'), { recursive: true });
  writeFileSync(join(r.y.dir, 'workspace/报告.md'), '# 报告\n');
  for (const via of ALL) {
    r.y.fake.plan.push({ text: '', toolCalls: [{ name: 'send_file', arguments: { path: '报告.md' } }] });
    await step(`${VIA_LABELS[via]}发文件`, () => talk(r, via, '把报告发我', `发你了${VIA_LABELS[via]}`));
  }
  await step('Telegram、飞书、WhatsApp 收到文件', async () => {
    await until('Telegram 文件', () => r.tg.sentOf('sendDocument').some((s) => s.fileName === '报告.md'));
    await until('飞书文件', () => r.fs.uploads.some((u) => u.kind === 'file' && u.name === '报告.md'));
    await until('WhatsApp 文件', () => r.wa.sent.some((s) => s.fileName === '报告.md'));
  });
  await step('微信换成路径', async () => {
    const t = await until('微信路径', () => r.out('weixin').find((x) => x.includes('报告.md')));
    ok(t.includes('文件在 Mac 上') && t.includes('微信里发不了文件'), `微信收到 ${t}`);
  });
} };

export default [C1, C2, C3, C4, C5, C6, C7, C8, C9] satisfies Scenario[];
