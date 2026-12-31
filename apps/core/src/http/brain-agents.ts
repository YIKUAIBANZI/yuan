// 模型页上一家家本机 agent 的进出：连上断开、停用、改显示名、主人填命令加的、从 ACP 登记处加的。
// 进出都要重盖工人表（连上的 agent 自动成同名工人），看板听 brain.changed 重拉。
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { BrainId, BrainResponse, RegistryResponse } from '@yuan/shared';
import { addedAgents, agentOf, loadAgents } from '../agent/brain/catalog.ts';
import type { AddedAgent } from '../agent/brain/catalog.ts';
import { isCli } from '../agent/brain/chain.ts';
import type { BrainChain } from '../agent/brain/chain.ts';
import { InstallError } from '../agent/brain/install.ts';
import type { AgentInstaller } from '../agent/brain/install.ts';
import { addedFrom, catalogMatch, installOf, registryView } from '../agent/brain/registry.ts';
import type { AgentRegistry, RegistryContext } from '../agent/brain/registry.ts';
import type { Ledger } from '../ledger/db.ts';
import { platform } from '../platform/index.ts';
import { setSetting } from '../settings/store.ts';
import { workerNameOf } from '../workers/registry.ts';
import { runningCounts } from '../workers/status.ts';

// 从登记处加一家时等它第一次握手的上限：npx、uvx 要现下包，慢的网要一两分钟。
const FIRST_START_MS = 3 * 60_000;
const INSTALL_STATUS = { 下载不了: 502, 校验值对不上: 422, 包里没有它的可执行文件: 422 } as const;
const connectMany = z.strictObject({ ids: z.array(z.string()).min(1) });
const enabledBody = z.strictObject({ on: z.boolean() });
const labelBody = z.strictObject({ label: z.string().trim().max(64) });
const agentBody = z.strictObject({ label: z.string().trim().min(1).max(64), command: z.string().trim().min(1).max(2000) });

/** 按 shell 的引号规则拆一条命令：单引号里原样，别处反斜杠算不算转义看系统（Mac 上双引号里认 \" \\ \$ \`，引号外转义下一个字）。不展开变量、不经 shell 执行。引号没配对给 undefined。 */
export function splitCommand(text: string): string[] | undefined {
  const out: string[] = [];
  let word = ''; let open = false; let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote === "'") { if (ch === "'") quote = undefined; else word += ch; continue; }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === '\\' && i + 1 < text.length && platform.shell.escapes(text[i + 1] as string, true)) word += text[++i];
      else word += ch;
      continue;
    }
    if (/\s/.test(ch)) { if (open) out.push(word); word = ''; open = false; continue; }
    open = true;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '\\' && i + 1 < text.length && platform.shell.escapes(text[i + 1] as string, false)) word += text[++i];
    else word += ch;
  }
  if (quote) return undefined;
  if (open) out.push(word);
  return out;
}

export function mountBrainAgents(app: Hono, o: {
  chain: BrainChain; ledger: Ledger; registry: AgentRegistry;
  /** 按登记处 id 取图标的 SVG。 */
  icon: (id: string) => Promise<string | undefined>;
  /** 现下现装登记处的安装包；不给时只给安装包的那几家算 missing。 */
  installer?: AgentInstaller;
  /** 推 brain.changed，回整页。fresh 还清掉各家状态的缓存（要重问装没装、登没登）。 */
  done: () => Promise<BrainResponse>;
  fresh: () => Promise<BrainResponse>;
}): void {
  const { chain, ledger, registry } = o;
  // 这家当工人手上有活就不断、不停用：那几张票还要它接着做。
  const busy = (id: BrainId) => Boolean(runningCounts(ledger).get(workerNameOf(id)));
  /** 存下主人加的这几家，按新名单重认、重扫。 */
  const save = (list: AddedAgent[]) => { setSetting(ledger, 'brain.agents', list); loadAgents(ledger.db); chain.shelf.rescan(); };
  const context = (): RegistryContext => ({ find: (c) => chain.shelf.find(c), connected: (id) => Boolean(chain.brains[id]), added: addedAgents(ledger.db),
    install: Boolean(o.installer) });

  app.post('/api/brain/agents/:id/connect', async (c) => {
    const id = c.req.param('id');
    const failed = agentOf(id) || id === 'deepseek' ? chain.connect(id) : '不是本机 agent';
    return failed ? c.json({ error: failed }, 409) : c.json(await o.fresh());
  });
  // 「可添加」里一键全连：按给的次序连，连不上的跳过，回连完以后的整页。
  app.post('/api/brain/agents/connect', async (c) => {
    const input = connectMany.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    for (const id of input.data.ids) if (agentOf(id) || id === 'deepseek') chain.connect(id);
    return c.json(await o.fresh());
  });
  // 主人加的断开就是移除：定义一起删。
  app.delete('/api/brain/agents/:id', async (c) => {
    const id = c.req.param('id');
    if (busy(id)) return c.json({ error: '它手上还有活' }, 409);
    const added = addedAgents(ledger.db);
    const def = added.find((a) => a.id === id);
    const failed = await chain.disconnect(id);
    if (failed && !def) return c.json({ error: failed }, 409);
    if (def) save(added.filter((a) => a.id !== id));
    if (def?.registry) await o.installer?.remove(def.registry.id);
    return c.json(await o.fresh());
  });
  app.put('/api/brain/:id/enabled', async (c) => {
    const id = c.req.param('id');
    const input = enabledBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    const brain = isCli(id) ? chain.brains[id] : undefined;
    if (isCli(id) ? !brain : !chain.order().includes(id)) return c.json({ error: '未连接' }, 409);
    if (!input.data.on && busy(id)) return c.json({ error: '它手上还有活' }, 409);
    chain.setOff(id, !input.data.on);
    if (!input.data.on) await brain?.close();
    return c.json(await o.fresh());
  });
  app.put('/api/brain/:id/label', async (c) => {
    const id = c.req.param('id');
    const input = labelBody.safeParse(await c.req.json().catch(() => null));
    if (!isCli(id) || !agentOf(id)) return c.json({ error: '参数无效' }, 400);
    if (!input.success) return c.json({ error: '名字最多 64 个字' }, 400);
    chain.setLabel(id, input.data.label);
    return c.json(await o.done());
  });

  /** 主人填的一条命令：拆开，可执行文件要在找 agent 的目录里找得到（或是存在的绝对路径）。 */
  const parseAgent = async (body: unknown): Promise<{ label: string; command: string; args: string[]; typed: string } | { error: string }> => {
    const input = agentBody.safeParse(body);
    if (!input.success) return { error: input.error.issues[0]?.path[0] === 'label' ? '要填名字' : '找不到这个命令' };
    const [exe, ...args] = splitCommand(input.data.command) ?? [];
    const command = exe && chain.shelf.find(exe);
    return command ? { label: input.data.label, command, args, typed: input.data.command } : { error: '找不到这个命令' };
  };
  app.post('/api/brain/agents', async (c) => {
    const input = await parseAgent(await c.req.json().catch(() => null));
    if ('error' in input) return c.json({ error: input.error }, 400);
    const id = `acp-${randomBytes(4).toString('hex')}`;
    const added = addedAgents(ledger.db);
    save([...added, { id, ...input }]);
    const failed = chain.connect(id);
    if (failed) { save(added); return c.json({ error: failed }, 409); }
    return c.json(await o.fresh());
  });
  // 改名字和命令：按新命令重造，旧进程关掉。显示名跟着表单走，改过的那个清掉。
  app.put('/api/brain/agents/:id', async (c) => {
    const id = c.req.param('id');
    const added = addedAgents(ledger.db);
    const old = added.find((a) => a.id === id && a.typed !== undefined);
    if (!old) return c.json({ error: '没有这个 agent' }, 404);
    const input = await parseAgent(await c.req.json().catch(() => null));
    if ('error' in input) return c.json({ error: input.error }, 400);
    save(added.map((a) => a.id === id ? { id, ...input } : a));
    chain.setLabel(id, '');
    await chain.remake(id);
    return c.json(await o.fresh());
  });

  // 当图片给：带 sandbox，有人直接打开这个地址时 SVG 里的脚本也跑不了。
  app.get('/api/brain/icons/:id{[\\w.-]+}', async (c) => {
    const svg = await o.icon(c.req.param('id'));
    return svg === undefined ? c.notFound() : c.body(svg, 200, { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=86400',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'x-content-type-options': 'nosniff' });
  });
  app.get('/api/brain/registry', async (c) => c.json(await registry.list().then(
    (entries): RegistryResponse => ({ agents: registryView(entries, context()) }),
    (): RegistryResponse => ({ agents: [], error: '登记处连不上' }))));
  // 加一家：对得上清单、本机装着的就是连上清单里那家；别的照登记处现在的版本存一条定义再连上。已经加过的再加 = 更新到登记处现在的版本。
  // npx、uvx 第一次起要现下包：这里等第一次握手做完（下包在里面）再回，最多等 FIRST_START_MS；新加的起不来就撤掉，回 422。
  // 只给安装包的先下好、核过校验值、装进 <agents>/<id>/<版本>/ 再存定义；新加的起不来连装的一起删，更新的换上以后删旧版本。
  app.post('/api/brain/registry/:id/add', async (c) => {
    const entries = await registry.list().catch(() => undefined);
    if (!entries) return c.json({ error: '登记处连不上' }, 502);
    const entry = entries.find((e) => e.id === c.req.param('id'));
    const ctx = context();
    const view = entry && registryView([entry], ctx)[0];
    if (!entry || !view) return c.json({ error: '登记处没有它' }, 404);
    const local = catalogMatch(entry, ctx);
    if (local) { const failed = chain.connect(local); return failed ? c.json({ error: failed }, 409) : c.json(await o.fresh()); }
    const pkg = installOf(entry, ctx);
    let installed: string | undefined;
    if (pkg && o.installer) {
      try { installed = await o.installer.install(entry.id, entry.version, pkg); }
      catch (error) { if (error instanceof InstallError) return c.json({ error: error.reason }, INSTALL_STATUS[error.reason]); throw error; }
    }
    const def = addedFrom(entry, ctx, installed);
    if (!def) return c.json({ error: '本机起不了它' }, 409);
    const fresh = !ctx.added.some((a) => a.id === def.id);
    save([...ctx.added.filter((a) => a.id !== def.id), def]);
    const undo = async () => { save(ctx.added); if (installed) await o.installer?.remove(entry.id); };
    if (fresh) {
      const failed = chain.connect(def.id);
      if (failed) { await undo(); return c.json({ error: failed }, 409); }
    } else {
      await chain.remake(def.id);
      if (installed) await o.installer?.keepOnly(entry.id, entry.version);
    }
    const first = await Promise.race([chain.brains[def.id]?.detect(), delay(FIRST_START_MS, undefined, { ref: false })]);
    if (fresh && !first?.ok && first?.reason !== '未登录') {
      await chain.disconnect(def.id); await undo();
      return c.json({ error: '起不来' }, 422);
    }
    return c.json(await o.fresh());
  });
}
