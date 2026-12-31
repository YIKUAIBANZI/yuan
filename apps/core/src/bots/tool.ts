// 元应主人的话直接建一个 bot（和看板的「建一个」走同一个建法），或者自己提议一个、主人点卡才建。
// bot 那几轮多一个 set_role：自己问清楚岗位以后写下来，主人在对话里改了它的职责也用它。
import { z } from 'zod';
import { absolute } from '../agent/hands/paths.ts';
import type { ToolFactory } from '../agent/types.ts';
import type { Bots } from './service.ts';
import { named } from './store.ts';

const args = z.strictObject({ name: z.string().max(20), role: z.string().max(4000).optional(), skills: z.array(z.string()).optional() });
const roleArgs = z.strictObject({ role: z.string().min(1).max(4000) });
const proposeArgs = z.strictObject({ name: z.string().max(20), role: z.string().max(4000), skills: z.array(z.string()), reason: z.string().max(500), domain: z.string().max(40).optional() });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

const kitArgs = z.strictObject({ bot: z.string().trim().min(1), mcp: z.array(z.string()).optional(), skills: z.array(z.string()).optional(), folder: z.string().trim().optional() });
const names = { type: 'array', items: { type: 'string' } };

/** 元按主人的话把外部服务、技能分给专岗；bot 自己不能给自己加。 */
export const botKitTools = (bots: Bots): ToolFactory => (env) => env.bot || !bots.list().bots.length ? [] : [{
  name: 'set_bot_kit', label: '分配工具',
  description: '把接好的外部服务（Gmail、Notion 这类）或技能交给某个专岗，或收回来，也定它的资料文件夹：主人说「Gmail 交给邮件」「Gmail 你自己留着」「内容的资料在 运营 文件夹」时用。同一个服务可以同时给几个专岗，不用先从别人那收回；有专岗带着的，你这里就没有，要用得派活给它。一个服务都没单独给的专岗和你一样，能用没人带的；给了任意一个，它就只剩给它的那些。技能谁都能用，交给它是让它先看这几个。'
    + '浏览器、主人的 Chrome、电脑操控你和每个专岗都有，不用分也收不回。'
    + '参数：bot 专岗名；mcp、skills 是改完以后它带的全部名字，不是增量，不填的不动；mcp 空数组是单独给它的都收回，它回到能用没人带的，skills 空数组是一个都不带；folder 是资料文件夹的绝对路径，要已经有的，空字符串是回到默认的那个。只填 bot 是看它现在带什么、有哪些能分。',
  parameters: { type: 'object', properties: { bot: { type: 'string' }, mcp: names, skills: names, folder: { type: 'string' } }, required: ['bot'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = kitArgs.safeParse(raw);
    if (!p.success) throw new Error('要 bot；mcp、skills 填名字的数组，folder 填路径。');
    const all = bots.list().bots;
    const bot = named(all, p.data.bot);
    if (!bot) throw new Error(`没有叫「${p.data.bot}」的专岗。现有的：${all.map((b) => b.name).join('、')}`);
    const { mcp, skills, folder } = p.data;
    const change = mcp || skills || folder !== undefined;
    const r = change ? bots.patch(bot.id, { ...(mcp && { mcp }), ...(skills && { skills }), ...(folder !== undefined && { folder: folder && absolute(env.hands, folder) || null }) }) : bot;
    if ('error' in r) throw new Error(`${r.error}。能分的外部服务：${bots.servers().join('、') || '没有'}`);
    return say(`「${r.name}」带着：外部服务 ${r.mcp.join('、') || '没单独给，和元一样能用没人带的'}；技能 ${r.skills.join('、') || '没有'}；资料在 ${r.folder.path}。${change ? '下一轮起生效。' : `能分的外部服务：${bots.servers().join('、') || '没有'}。`}`);
  },
}];

export const botTools = (bots: Bots): ToolFactory => (env) => [{
  name:'setup_delivery_team', label:'建产品与验收岗',
  description:'仅在用户明确要求建产品与验收两岗时用，一次配置，已有同配置直接复用。',
  parameters:{type:'object',properties:{product_bot:{type:'string'},review_bot:{type:'string'}},required:['product_bot','review_bot'],additionalProperties:false},
  execute:async(_id,raw)=>{
    if(env.bot || !env.chatIds?.length) throw new Error('只能由元在用户发话时建立');
    const name=z.string().trim().min(1).max(20);
    const p=z.strictObject({product_bot:name,review_bot:name}).parse(raw);
    return say(bots.setupTeam(p.product_bot,p.review_bot));
  },
}, {
  name: 'create_bot', label: '建 bot',
  description: [
    '设一个专岗（bot）：它有自己的一条对话，只带这一类活的岗位说明和技能，主人之后能直接在那条对话里找它。',
    '只在主人这一句话里亲口要你建一个时才调。你自己觉得该有一个时用 propose_bot。',
    '参数：name 名字，20 字以内，不能和现有的重名；role 岗位说明，写这个岗做什么、怎么交代活，照主人的意思写——主人只给了个名头、没说清做什么就不填，它会在自己的对话里跟主人问清楚；skills 可选，它带的技能名，不给就按岗位说明从现有技能里挑。',
  ].join('\n'),
  parameters: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' }, skills: { type: 'array', items: { type: 'string' } } }, required: ['name'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = args.safeParse(raw);
    if (!p.success) throw new Error('要 name，不超过 20 字。');
    const r = await bots.create(p.data);
    if ('error' in r) throw new Error(r.error);
    env.madeBot?.({ id: r.id, name: r.name, conv: r.conv });
    return say(r.role ? `建好了「${r.name}」，带的技能：${r.skills.join('、') || '没有'}。它马上会在自己的对话里先开口。看板会在你这句回话下面带一行去它对话的入口，回话里不用贴链接。`
      : `建好了「${r.name}」，还没有岗位说明，它马上会在自己的对话里先开口，跟主人问清楚。看板会在你这句回话下面带一行去它对话的入口，回话里请主人过去跟它说，不用贴链接。`);
  },
}, {
  name: 'propose_bot', label: '提议 bot',
  description: [
    '提议设一个专岗（bot）：你自己觉得该有一个时用——主人常找你做同一类活，或者专岗名单下面提示某个领域的技能攒够了。主人亲口要你建的用 create_bot。',
    '调了以后看板在你这句话下面出一张卡，主人点了才建；回话里说一句为什么，不用复述卡上的内容。主人说过不用的别再提。',
    '参数：name 名字，20 字以内；role 岗位说明，写这个岗做什么、怎么交代活；skills 它带的技能名，从现有技能里挑；reason 一句话依据，只进记录，不上卡；domain 只在是因为某个领域的技能攒够了才提时填那个领域名。',
  ].join('\n'),
  parameters: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' }, skills: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, domain: { type: 'string' } },
    required: ['name', 'role', 'skills', 'reason'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = proposeArgs.safeParse(raw);
    if (!p.success) throw new Error('要 name、role、skills、reason；name 不超过 20 字。');
    const r = bots.propose(p.data);
    if ('error' in r) throw new Error(r.error);
    env.proposedBot?.(r);
    return say(`提了「${r.name}」，卡会跟在你这句话下面，主人点了才建。`);
  },
}, ...(env.bot ? [{
  name: 'set_role', label: '定岗位说明',
  description: [
    '写下你这个岗的岗位说明，之后每一轮都照它做。刚建、还没有岗位说明时，问清楚了就调；主人在对话里加了、改了你的职责也调。',
    '参数：role 岗位说明全文（不是增量）：做哪些事、交什么出来、做到什么样算好、用什么工具和账号、哪些事先问主人。用主人的话写，他没说过的别添。',
  ].join('\n'),
  parameters: { type: 'object', properties: { role: { type: 'string' } }, required: ['role'], additionalProperties: false },
  execute: async (_id: string, raw: unknown) => {
    const p = roleArgs.safeParse(raw);
    if (!p.success) throw new Error('要 role，不能空着。');
    const r = await bots.setRole((env.bot as { id: string }).id, p.data.role);
    if ('error' in r) throw new Error(r.error);
    return say(`岗位说明记下了，带的技能：${r.skills.join('、') || '没有'}。主人在你的资料页看得到、改得了。`);
  },
}] : [])];
