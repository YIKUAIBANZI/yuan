// 前台大脑的看板接口：整页快照、当大脑的几家和先后、每家默认用哪个模型哪档（和当大脑时专门挑的）、型号偏好、本机 agent 的连接方式、主人自己加的 API 模型、
// 切换记录、CLI 要的权限，和后台两件事各用谁（判断意图的 Jev、整理记忆的模型）。连上断开、停用、改名、自己加的 agent 和 ACP 登记处在 brain-agents.ts。
import { setTimeout as delay } from 'node:timers/promises';
import type { Hono } from 'hono';
import { z } from 'zod';
import { MODEL_APIS } from '@yuan/shared';
import type { ApiFormat, BackgroundView, BrainId, BrainPick, BrainResponse, BrainTransport, BrainView, CustomModel, FoundAgent, LinkMode } from '@yuan/shared';
import { consolidateChoice, noticeChoice } from '../agent/brain/api-models.ts';
import { addedAgents, agentOf, iconOf } from '../agent/brain/catalog.ts';
import { arrange, defaultPick, isCli } from '../agent/brain/chain.ts';
import type { BrainChain } from '../agent/brain/chain.ts';
import { labelOf, specOf } from '../agent/brain/custom.ts';
import type { CustomModels, StoredModel } from '../agent/brain/custom.ts';
import { permitVerb } from '../agent/brain/permits.ts';
import type { BrainPermits } from '../agent/brain/permits.ts';
import { iconAt, presetIcon } from '../agent/brain/preset-icons.ts';
import { MODEL_PRESETS } from '../agent/brain/presets.ts';
import { probeJev, probeModel } from '../agent/brain/probe.ts';
import type { AgentInstaller } from '../agent/brain/install.ts';
import type { AgentRegistry } from '../agent/brain/registry.ts';
import type { BrainLogin, BrainProvider } from '../agent/brain/types.ts';
import { JEV_KEY, JEV_URL } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { KEY_ERROR, keychainEntry, MODEL_KEY_PATTERN, resolveKey } from '../secrets.ts';
import type { RunSecurity } from '../secrets.ts';
import { applySettings, getSetting, setSetting } from '../settings/store.ts';
import type { Live } from '../settings/store.ts';
import { mountBrainAgents } from './brain-agents.ts';

const TRANSPORTS: Record<BrainTransport, string> = { native: '原生', acp: 'ACP' };
const LINKS: { id: LinkMode; label: string }[] = [{ id: 'auto', label: '自动' }, { id: 'native', label: TRANSPORTS.native }, { id: 'acp', label: TRANSPORTS.acp }];
const dual = (id: BrainId) => agentOf(id)?.transports.length === 2;
const FORMATS: ApiFormat[] = [
  { id: 'openai-completions', label: 'OpenAI Chat Completions', suffix: '/chat/completions', example: 'https://api.openai.com/v1' },
  { id: 'anthropic-messages', label: 'Anthropic Messages', suffix: '/v1/messages', example: 'https://api.anthropic.com' },
];
const MAX_TOKENS = 8000;
// 问一次要起 CLI 进程，看板每次打开都问太慢；一分钟内用上次的。
const FRESH_MS = 60_000;
// 单路探测超时：单个慢/挂死的 agent 不能把整页 /api/brain 拖死，同时给冷启动较慢的 ACP 进程留足余量。
const DETECT_TIMEOUT_MS = 30_000;
const TIMEOUT_SENTINEL = Symbol('detect-timeout');
// 降级原因给看板的词；账本里存的是代码。
const REASONS: Record<string, string> = { rate_limit: '限流', auth: '登录失效', spawn: '起不来', timeout: '超时', other: '出错', recovered: '恢复' };
const word = (reason: string) => REASONS[reason] ?? reason;

const linkBody = z.strictObject({ mode: z.enum(['auto', 'native', 'acp']) });
const loginBody = z.strictObject({ methodId: z.string().trim().min(1).max(128).optional() });
const pickBody = z.strictObject({ model: z.string(), effort: z.string().nullable() });
const chainBody = z.strictObject({ chain: z.array(z.string()).min(1) });
const prefsBody = z.strictObject({ off: z.array(z.string()), starred: z.array(z.string()), order: z.array(z.string()) });
const intentBody = z.strictObject({ model: z.string().trim().min(1).max(200), base_url: z.url({ protocol: /^https?$/ }), key: z.string() });
const consolidateBody = z.strictObject({ id: z.string(), model: z.string().optional(), effort: z.string().nullable().optional() });
const noticeBody = z.strictObject({ id: z.string().nullable(), model: z.string().optional(), effort: z.string().nullable().optional() });
const modelBody = z.strictObject({
  api: z.enum(MODEL_APIS),
  url: z.url({ protocol: /^https?$/ }),
  full_url: z.boolean(),
  model: z.string().trim().min(1).max(200),
  label: z.string().trim().max(64),
  max_tokens: z.number().int().positive().max(1_000_000),
  key: z.string(),
});
// 校验失败只说哪一栏不对，不带请求体原文：里面有密钥。
const URL_ERROR = '地址要是 http:// 或 https:// 开头的完整网址';
const FIELD_ERRORS: Record<string, string> = {
  api: '接口格式不对', url: URL_ERROR, full_url: '参数无效', model: '要填模型 ID',
  label: '展示名称最多 64 个字', max_tokens: '最大输出要是正整数', key: KEY_ERROR,
};
const INTENT_ERRORS: Record<string, string> = { model: '要填模型 ID', base_url: URL_ERROR, key: KEY_ERROR };

type Parsed = { model: CustomModel; key: string } | { error: string };
async function parseModel(body: unknown): Promise<Parsed> {
  const input = modelBody.safeParse(body);
  if (!input.success) return { error: FIELD_ERRORS[String(input.error.issues[0]?.path[0])] ?? '参数无效' };
  const { key, ...model } = input.data;
  if (key !== '' && !MODEL_KEY_PATTERN.test(key)) return { error: KEY_ERROR };
  return { model, key };
}

/** 元换接话的模型（change_setting 的 brain 那项）用的：和看板同一份快照、同一套校验；done 推 brain.changed 并返回改后的快照。 */
export type BrainDesk = {
  chain: BrainChain;
  snapshot: () => Promise<BrainResponse>;
  checkPick: (id: BrainId, body: unknown) => Promise<BrainPick | { error: string; status: 400 | 409 }>;
  done: () => Promise<BrainResponse>;
  warm?: () => void;
};

export function mountBrain(app: Hono, o: {
  chain: BrainChain; models: CustomModels; permits: BrainPermits; ledger: Ledger;
  /** 运行中的配置：接、断 Jev 后把设置重新盖上去，当场生效。 */
  live: Live;
  security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity };
  /** ACP 登记处：「添加提供方」页列的那些。 */
  registry: AgentRegistry;
  /** 按登记处 id 取图标；不给就一个都没有（看板画名字头一个字）。 */
  icon?: (id: string) => Promise<string | undefined>;
  /** 现下现装只给安装包的那几家；不给就装不了，那几家算没装。 */
  installer?: AgentInstaller;
  /** 更换首位大脑后触发非阻塞预热（warm standby）。 */
  warm?: () => void;
  /** 单家 agent 探测超时（毫秒，测试可调短）。 */
  detectTimeoutMs?: number;
  /** 视图快照的新鲜窗口（毫秒，测试可调短）。 */
  freshMs?: number;
  modelsChanged?: (id: string, list: BrainView['models']) => void;
  changed: () => void;
}): BrainDesk {
  const { chain, models, permits, ledger, live, security } = o;
  const config = live.config;
  const keychain = keychainEntry(security);
  const detectTimeoutMs = o.detectTimeoutMs ?? DETECT_TIMEOUT_MS;
  const freshMs = o.freshMs ?? FRESH_MS;
  let settled: { at: number; views: BrainView[] } | undefined;
  let inflight: { seq: number; promise: Promise<BrainView[]> } | undefined;
  let seq = 0;

  const deepseek = (): BrainView => {
    const m = config.models.router;
    return { id: 'deepseek', kind: 'api', label: 'DeepSeek', icon: presetIcon('deepseek'), ...(m ? { pick: { model: m.model, effort: null } } : { unavailable: { reason: '没配置模型' } }),
      models: m ? [{ id: m.model, label: m.model, efforts: [] }] : [] };
  };
  // 这里只放要起进程问的（装没装、登没登、版本账号、型号）；名字、停用、型号偏好这些设置在 snapshot 现盖，改了不用重问。
  const cliView = async (id: BrainId, brain: BrainProvider): Promise<BrainView> => {
    const agent = agentOf(id);
    const base = { id, kind: 'cli' as const, label: agent?.label ?? id };
    // 停用的不起进程。
    if (chain.isOff(id)) return { ...base, models: [] };
    const a = await brain.detect();
    chain.loggedIn.delete(id);
    const about = !a.ok && a.missing ? {} : await brain.about?.() ?? {};
    const own = { ...base, ...(about.codex && { codex: about.codex }), ...(about.version && { version: about.version }), ...(about.account && { account: about.account }) };
    if (!a.ok) return { ...own, unavailable: { reason: a.reason, ...(a.command && { command: a.command }), ...(a.login && { login: a.login }),
      ...(a.authMethods?.length && { auth_methods: a.authMethods }) }, models: [] };
    // 登着但列不出模型：多半是刚掉线，当用不了。
    const list = await brain.listModels().catch(() => undefined);
    if (!list?.length) return { ...own, unavailable: { reason: '列不出模型' }, models: [] };
    // 只有一条路的就是那条；两条路的看它这会儿实际走的。
    const transport = brain.transport?.() ?? (agent?.transports.length === 1 ? agent.transports[0] : undefined) ?? 'native';
    return { ...own, connection: { transport, label: TRANSPORTS[transport] }, models: list };
  };
  const cliViewSafe = async (id: BrainId, brain: BrainProvider): Promise<BrainView> => {
    const agent = agentOf(id);
    const base = { id, kind: 'cli' as const, label: agent?.label ?? id };
    if (chain.isOff(id)) return { ...base, models: [] };
    const ac = new AbortController();
    const work = cliView(id, brain).catch((): BrainView => ({ ...base, unavailable: { reason: '检测失败' }, models: [] }));
    const timedOut = delay(detectTimeoutMs, TIMEOUT_SENTINEL, { signal: ac.signal }).catch(() => undefined);
    try {
      const res = await Promise.race([work, timedOut]);
      if (res === TIMEOUT_SENTINEL) {
        brain.clearCache?.();
        return { ...base, unavailable: { reason: '检测超时' }, models: [] };
      }
      return res as BrainView;
    } finally {
      ac.abort();
    }
  };
  const loadViews = async (): Promise<BrainView[]> => {
    const entries = Object.entries(chain.brains);
    const results = await Promise.allSettled(entries.map(([id, brain]) => cliViewSafe(id, brain)));
    const list = results.map((res, i): BrainView => {
      if (res.status === 'fulfilled') return res.value;
      const entry = entries[i];
      const id = entry ? entry[0] : '';
      return { id, kind: 'cli', label: agentOf(id)?.label ?? id, unavailable: { reason: '检测失败' }, models: [] };
    });
    return [...list, deepseek()];
  };
  const refreshViews = (notifyOnDone: boolean): Promise<BrainView[]> => {
    if (inflight) return inflight.promise;
    const mySeq = ++seq;
    const promise = loadViews().then((list) => {
      if (seq === mySeq) {
        settled = { at: Date.now(), views: list };
        inflight = undefined;
        if (notifyOnDone) o.changed();
      }
      return list;
    }, (e: unknown) => {
      if (seq === mySeq) inflight = undefined;
      throw e;
    });
    inflight = { seq: mySeq, promise };
    return promise;
  };
  const views = (): Promise<BrainView[]> => {
    if (settled) {
      if (Date.now() - settled.at < freshMs) return Promise.resolve(settled.views);
      // 已有旧快照时先立即返回，后台重验完成后推 brain.changed。
      void refreshViews(true).catch(() => {});
      return Promise.resolve(settled.views);
    }
    return refreshViews(false);
  };
  const invalidate = (clearProviders: boolean) => {
    seq++;
    settled = undefined;
    inflight = undefined;
    if (clearProviders) for (const brain of Object.values(chain.brains)) brain.clearCache?.();
  };
  // 自己加的模型不进缓存：加、改、删、存密钥都要马上看得到。
  const customView = async (m: StoredModel): Promise<BrainView> => {
    const { id, ...custom } = m;
    const hasKey = (await models.keys.get(id)) !== undefined;
    const icon = iconAt(m.url);
    return { id, kind: 'api', label: labelOf(m), ...(icon && { icon }), custom, models: [{ id: m.model, label: m.model, efforts: [] }],
      ...(hasKey ? { pick: { model: m.model, effort: null } } : { unavailable: { reason: '没存密钥' } }) };
  };
  // 订阅 CLI 在不在、列得出哪些型号，看模型页那份快照，不另起进程。
  const listedOf = (all: BrainView[]) => async (id: BrainId) => { const v = all.find((x) => x.id === id); return v && !v.unavailable ? v.models : undefined; };
  const consolidate = async () => {
    const all = await views();
    return consolidateChoice({ config, models, chain, ledger, listed: listedOf(all) });
  };
  const notice = async () => {
    const all = await views();
    return noticeChoice({ config, models, chain, ledger, listed: listedOf(all) });
  };
  const background = async (): Promise<BackgroundView> => {
    const intent = config.models.intent;
    const all = await views();
    const listed = listedOf(all);
    const [cons, notc] = await Promise.all([
      consolidateChoice({ config, models, chain, ledger, listed }),
      noticeChoice({ config, models, chain, ledger, listed }),
    ]);
    return {
      intent: intent ? { model: intent.model, base_url: intent.base_url, has_key: (await resolveKey(intent, security)) !== undefined } : null,
      intent_url: JEV_URL,
      consolidate: { value: cons.value, options: cons.options, pick: cons.cli?.pick ?? null },
      notice: { custom: notc.custom, value: notc.value, options: notc.options, pick: notc.cli?.pick ?? null },
    };
  };
  /** 本机 agent 那一行的本名、显示名、图标、起法，和主人加的那几家带的命令或登记处版本。 */
  const cliExtra = (id: BrainId): Partial<BrainView> => {
    const a = agentOf(id);
    const path = chain.shelf.path(id);
    const def = addedAgents(ledger.db).find((x) => x.id === id);
    const latest = def?.registry && o.registry.cached()?.find((e) => e.id === def.registry?.id)?.version;
    const icon = iconOf(id);
    return { name: a?.label ?? id, label: chain.label(id) ?? id, ...(icon && { icon }),
      ...(path && { runtime: { command: path, args: a?.transports.includes('native') ? [] : a?.args ?? [] } }),
      ...(def?.typed !== undefined && { agent: { command: def.typed } }),
      ...(def?.registry && { registry: { ...def.registry, ...(latest && latest !== def.registry.version && { latest }) } }) };
  };
  const snapshot = async (): Promise<BrainResponse> => {
    const all = [...await views(), ...await Promise.all(models.list().map(customView))];
    const checked = settled?.at ?? Date.now();
    const list = all.map((v): BrainView => {
      const down = chain.isDown(v.id);
      const shown = arrange(v.models, chain.modelPrefs(v.id));
      const pick = v.kind === 'cli' ? defaultPick(chain.pick(v.id), shown) ?? v.pick : v.pick;
      const brainPick = chain.brainPick(v.id);
      return { ...v, ...(v.kind === 'cli' && cliExtra(v.id)), ...(v.codex && { runtime: { command: v.codex.command, args: [] } }), ...(chain.isOff(v.id) && { off: true as const }), models: shown,
        ...(down && { down: word(down) }), ...(pick && { pick }), ...(brainPick && { brain_pick: brainPick }),
        ...(v.kind === 'cli' && dual(v.id) && { link: { mode: chain.linkMode(v.id), options: LINKS } }) };
    });
    const found = chain.shelf.installed().filter((id) => !chain.brains[id]).flatMap((id): FoundAgent[] => {
      const a = agentOf(id);
      const icon = iconOf(id);
      return a ? [{ id, label: a.label, via: TRANSPORTS[a.transports[0] ?? 'acp'], ...(icon && { icon }) }] : [];
    });
    // 配置文件那家被断开后也在这里连回去；没配就没得连。
    if (config.models.router && !chain.order().includes('deepseek')) found.push({ id: 'deepseek', label: 'DeepSeek', via: 'API', icon: presetIcon('deepseek') });
    return {
      brains: list,
      order: chain.order().filter((id) => list.some((v) => v.id === id)),
      chain: chain.chain().filter((id) => list.some((v) => v.id === id)),
      // 删掉的模型的切换记录一起不显示。
      switches: (ledger.db.prepare(`SELECT at, channel, from_brain AS "from", to_brain AS "to", reason FROM brain_switches
        WHERE (from_brain NOT LIKE 'api-%' OR from_brain IN (SELECT id FROM brain_models)) AND (to_brain NOT LIKE 'api-%' OR to_brain IN (SELECT id FROM brain_models))
        ORDER BY id DESC LIMIT 20`).all() as BrainResponse['switches']).map((s) => ({ ...s, reason: word(s.reason) })),
      permits: permits.pending().map((p) => ({ ...(permits.task(p.id) && { task: permits.task(p.id) as { id: string; title: string } }), ...(permits.always(p.id) && { always: permits.always(p.id) as string }), ...(permits.shot(p.id) && { shot: { x: permits.shot(p.id)?.x, y: permits.shot(p.id)?.y } }), id: p.id, short_code: p.short_code, brain: p.brain as BrainId, channel: p.channel, verb: permitVerb(p.tool), detail: p.detail, created_at: p.created_at })),
      found,
      checked_at: new Date(checked).toISOString(),
      background: await background(),
      formats: FORMATS,
      presets: MODEL_PRESETS.map((p) => ({ ...p, icon: presetIcon(p.id) })),
      max_tokens: MAX_TOKENS,
    };
  };
  const done = async () => { o.changed(); return snapshot(); };
  const fresh = async () => { invalidate(true); return done(); };

  app.get('/api/brain', async (c) => c.json(await snapshot()));
  app.post('/api/brain/claude/models/refresh', async (c) => {
    const brain = chain.brains.claude;
    if (!brain?.refreshModels || chain.isOff('claude')) return c.json({ error: 'Claude 未连接' }, 409);
    const list = await brain.refreshModels().catch(() => undefined);
    if (!list?.length) return c.json({ error: 'Claude 未返回型号，刷新失败' }, 502);
    if (chain.brains.claude !== brain || chain.isOff('claude')) return c.json({ error: 'Claude 连接已变，请重试' }, 409);
    if (settled) {
      // 不让先发出的整页检测把旧列表写回来，也不延长其他家的快照寿命。
      seq++; inflight = undefined;
      settled.views = settled.views.map(v => {
        if (v.id !== 'claude') return v;
        const next = { ...v, models: list };
        if (next.unavailable?.reason === '列不出模型') delete next.unavailable;
        return next;
      });
    }
    o.modelsChanged?.('claude', list);
    return c.json(await done());
  });
  app.post('/api/brain/detect', async (c) => { chain.shelf.rescan(); invalidate(true); return c.json(await snapshot()); });
  mountBrainAgents(app, { chain, ledger, registry: o.registry, icon: o.icon ?? (async () => undefined), ...(o.installer && { installer: o.installer }), done, fresh });
  app.put('/api/brain/:id/link', async (c) => {
    const id = c.req.param('id');
    const input = linkBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    if (!dual(id) || !chain.brains[id]) return c.json({ error: '这家只有一种连接方式' }, 409);
    chain.setLinkMode(id, input.data.mode);
    return c.json(await fresh());
  });
  // 这家的默认（pick）和它当大脑专门挑的（brain-pick）校验一样：模型要在它列出的里面，档位要是这个模型有的。
  const checkPick = async (id: BrainId, body: unknown): Promise<BrainPick | { error: string; status: 400 | 409 }> => {
    const input = pickBody.safeParse(body);
    if (!isCli(id) || !input.success) return { error: '参数无效', status: 400 };
    const view = (await views()).find((v) => v.id === id);
    const shown = view ? arrange(view.models, chain.modelPrefs(id)) : [];
    const model = shown.find((m) => m.id === input.data.model);
    if (!view || view.unavailable || !model) return { error: '这个模型现在用不了', status: 409 };
    if (model.off) return { error: '这个型号关掉了', status: 409 };
    const effort = input.data.effort;
    // null 是不指定档位，交给 CLI 自己的默认。
    if (effort !== null && !model.efforts.includes(effort)) return { error: '没有这一档', status: 409 };
    return input.data;
  };
  app.put('/api/brain/:id/pick', async (c) => {
    const id = c.req.param('id');
    const pick = await checkPick(id, await c.req.json().catch(() => null));
    if ('error' in pick) return c.json({ error: pick.error }, pick.status);
    chain.setPick(id, pick);
    return c.json(await done());
  });
  app.put('/api/brain/:id/brain-pick', async (c) => {
    const id = c.req.param('id');
    const pick = await checkPick(id, await c.req.json().catch(() => null));
    if ('error' in pick) return c.json({ error: pick.error }, pick.status);
    chain.setBrainPick(id, pick);
    return c.json(await done());
  });
  app.delete('/api/brain/:id/brain-pick', async (c) => {
    chain.setBrainPick(c.req.param('id'));
    return c.json(await done());
  });
  // 型号偏好整份换。关掉的正是这家默认用着的，默认换成剩下开着的第一个；当大脑专门挑的被关掉就清掉，回到跟默认走。
  app.put('/api/brain/:id/models', async (c) => {
    const id = c.req.param('id');
    const input = prefsBody.safeParse(await c.req.json().catch(() => null));
    if (!isCli(id) || !input.success) return c.json({ error: '参数无效' }, 400);
    const prefs = input.data;
    const shown = arrange((await views()).find((v) => v.id === id)?.models ?? [], prefs);
    if (shown.length && shown.every((m) => m.off)) return c.json({ error: '至少留一个型号' }, 400);
    const pick = chain.pick(id); const next = shown.find((m) => !m.off);
    if (pick && prefs.off.includes(pick.model) && next) chain.setPick(id, { model: next.id, effort: next.defaultEffort ?? null });
    if (prefs.off.includes(chain.brainPick(id)?.model ?? '')) chain.setBrainPick(id);
    chain.setModelPrefs(id, prefs);
    return c.json(await done());
  });
  // 当大脑的几家和先后：至少一家，每家都要连着、没停用，不重复。换首位后非阻塞预热新首位。
  app.put('/api/brain/chain', async (c) => {
    const input = chainBody.safeParse(await c.req.json().catch(() => null));
    const usable = (id: BrainId) => chain.order().includes(id) && !chain.isOff(id) && (!isCli(id) || chain.brains[id] !== undefined);
    if (!input.success || new Set(input.data.chain).size !== input.data.chain.length || !input.data.chain.every(usable)) return c.json({ error: '参数无效' }, 400);
    const prevHead = chain.chain()[0];
    chain.setChain(input.data.chain);
    const nextHead = chain.chain()[0];
    if (nextHead && nextHead !== prevHead) o.warm?.();
    return c.json(await done());
  });
  app.post('/api/brain/models', async (c) => {
    const input = await parseModel(await c.req.json().catch(() => null));
    if ('error' in input) return c.json({ error: input.error }, 400);
    if (input.key === '') return c.json({ error: '要填密钥' }, 400);
    const failed = await probeModel(specOf({ id: 'api-probe', ...input.model }), input.key);
    if (failed) return c.json({ error: failed }, 422);
    chain.chain();
    chain.adopt((await models.add(input.model, input.key)).id);
    return c.json(await done());
  });
  app.put('/api/brain/models/:id', async (c) => {
    const id = c.req.param('id');
    if (!models.get(id)) return c.json({ error: '没有这个模型' }, 404);
    const input = await parseModel(await c.req.json().catch(() => null));
    if ('error' in input) return c.json({ error: input.error }, 400);
    // 密钥留空是不换：拿存着的那把去试。
    const key = input.key || await models.keys.get(id);
    if (!key) return c.json({ error: '要填密钥' }, 400);
    const failed = await probeModel(specOf({ id: 'api-probe', ...input.model }), key);
    if (failed) return c.json({ error: failed }, 422);
    await models.update(id, input.model, input.key || undefined);
    return c.json(await done());
  });
  app.delete('/api/brain/models/:id', async (c) => {
    const id = c.req.param('id');
    if (!models.get(id)) return c.json({ error: '没有这个模型' }, 404);
    await models.remove(id);
    chain.forget(id);
    return c.json(await done());
  });
  app.put('/api/brain/intent', async (c) => {
    const input = intentBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: INTENT_ERRORS[String(input.error.issues[0]?.path[0])] ?? '参数无效' }, 400);
    const { model, base_url, key: typed } = input.data;
    if (typed !== '' && !MODEL_KEY_PATTERN.test(typed)) return c.json({ error: KEY_ERROR }, 400);
    // 密钥留空是不换：拿钥匙串里那把去试。看板接的 Jev 密钥固定在 yuan/jev-key。
    const key = typed || await resolveKey({ key: JEV_KEY }, security);
    if (!key) return c.json({ error: '要填密钥' }, 400);
    const failed = await probeJev({ model, baseUrl: base_url, key });
    if (failed) return c.json({ error: failed }, 422);
    if (typed) await keychain.set(JEV_KEY.service, JEV_KEY.account, typed);
    setSetting(ledger, 'models.intent', { model, base_url });
    applySettings(ledger, live);
    return c.json(await done());
  });
  app.delete('/api/brain/intent', async (c) => {
    setSetting(ledger, 'models.intent', null);
    applySettings(ledger, live);
    await keychain.delete(JEV_KEY.service, JEV_KEY.account);
    return c.json(await done());
  });
  app.put('/api/brain/consolidate', async (c) => {
    const input = consolidateBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !(await consolidate()).options.some((m) => m.id === input.data.id)) return c.json({ error: '参数无效' }, 400);
    const { id, model, effort } = input.data;
    // 带型号是点了订阅 CLI 的型号档位；不带是只换提供方，型号档位跟新那家的默认走。
    const pick = model === undefined ? null : await checkPick(id, { model, effort: effort ?? null });
    if (pick && 'error' in pick) return c.json({ error: pick.error }, pick.status);
    setSetting(ledger, 'models.consolidate', id);
    if (pick || getSetting(ledger, 'models.consolidate_pick')) setSetting(ledger, 'models.consolidate_pick', pick);
    return c.json(await done());
  });
  app.put('/api/brain/notice', async (c) => {
    const input = noticeBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    const { id, model, effort } = input.data;
    if (id === null) {
      setSetting(ledger, 'models.notice', null);
      if (getSetting(ledger, 'models.notice_pick')) setSetting(ledger, 'models.notice_pick', null);
      return c.json(await done());
    }
    if (!(await notice()).options.some((m) => m.id === id)) return c.json({ error: '参数无效' }, 400);
    const pick = model === undefined ? null : await checkPick(id, { model, effort: effort ?? null });
    if (pick && 'error' in pick) return c.json({ error: pick.error }, pick.status);
    setSetting(ledger, 'models.notice', id);
    if (pick || getSetting(ledger, 'models.notice_pick')) setSetting(ledger, 'models.notice_pick', pick);
    return c.json(await done());
  });
  app.post('/api/brain/:id/login', async (c) => {
    const id = c.req.param('id');
    const brain = chain.brains[id] as BrainProvider | undefined;
    if (!brain?.login) return c.json({ error: '这家不在这登录' }, 404);
    const parsed = loginBody.safeParse(await c.req.json().catch(() => ({})) ?? {});
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    let started: BrainLogin;
    try { started = await brain.login(parsed.data.methodId); }
    catch (e) { return c.json({ error: (e as Error).message || '登录没起起来' }, 422); }
    // 登完（或放弃）都重问一遍，看板那组跟着亮或继续灰。
    let loginDone = false;
    const after = started.done.then((ok) => { loginDone = true; invalidate(true); chain.loggedIn.delete(id); o.changed(); return ok; });
    if (started.url) return c.json({ url: started.url });
    // ACP authenticate 没 URL：短等一下，能立刻成或立刻报错就当场回；需要去浏览器点授权的回 pending，登完 SSE 推更新。
    const fast = await Promise.race([after, delay(600, 'pending' as const, { ref: false })]);
    if (fast === 'pending' && !loginDone) return c.json({ pending: true });
    return fast === true ? c.json({ ok: true }) : c.json({ error: started.error?.() || '登录没成' }, 422);
  });
  app.get('/api/brain/permits/:id/shot', (c) => {
    const shot = permits.shot(c.req.param('id'));
    return shot ? c.body(Buffer.from(shot.data, 'base64'), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' }) : c.json({ error: '这张卡已经不在等了' }, 404);
  });
  app.post('/api/brain/permits/:id/:decision{approve|always|reject}', (c) => {
    const ok = permits.decide(c.req.param('id'), c.req.param('decision') as 'approve' | 'always' | 'reject', 'board');
    return ok ? c.json({ ok: true }) : c.json({ error: '这张卡已经不在等了' }, 409);
  });
  return { chain, snapshot, checkPick, done, ...(o.warm && { warm: o.warm }) };
}
