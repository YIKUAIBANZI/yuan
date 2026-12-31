// ACP 登记处（https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json）：「添加提供方」页列出来的那些 agent，
// 每家现在能不能加、加了以后怎么起。只验用得上的字段；对得上元自己清单的走清单那条路。
import { basename } from 'node:path';
import { z } from 'zod';
import type { BrainId, RegistryAgent } from '@yuan/shared';
import { platform } from '../../platform/index.ts';
import { AGENTS, iconPath } from './catalog.ts';
import type { AddedAgent } from './catalog.ts';
import type { AgentPackage } from './install.ts';

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const FRESH_MS = 5 * 60_000;

const env = z.record(z.string(), z.string()).optional();
const pkg = z.object({ package: z.string().min(1), args: z.array(z.string()).optional(), env });
const bin = z.object({ archive: z.string().optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(), cmd: z.string(), args: z.array(z.string()).optional(), env });
const entry = z.object({
  // id 会当安装目录名：不能是 . 或 ..
  id: z.string().regex(/^\w[\w.-]*$/), name: z.string().min(1), version: z.string(), description: z.string().default(''),
  repository: z.string().optional(), website: z.string().optional(), icon: z.string().optional(),
  distribution: z.object({ npx: pkg.optional(), uvx: pkg.optional(), binary: z.record(z.string(), bin).optional() }),
});
export type RegistryEntry = z.infer<typeof entry>;

/** 登记处的一份名单，5 分钟内用上次的；拉不到就抛，由接口回「登记处连不上」。 */
export type AgentRegistry = { list(): Promise<RegistryEntry[]>; cached(): RegistryEntry[] | undefined };
export function agentRegistry(fetchJson: () => Promise<unknown>, now: () => number = Date.now): AgentRegistry {
  let last: { at: number; agents: RegistryEntry[] } | undefined;
  return {
    list: async () => {
      if (last && now() - last.at < FRESH_MS) return last.agents;
      const raw = z.object({ agents: z.array(z.unknown()) }).parse(await fetchJson());
      // 一家写坏了只丢那一家，不连累整页。
      const agents = raw.agents.flatMap((a) => { const r = entry.safeParse(a); return r.success ? [r.data] : []; });
      last = { at: now(), agents };
      return agents;
    },
    cached: () => last?.agents,
  };
}
export const fetchRegistry = async (): Promise<unknown> => (await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(15_000) })).json();
/** 一家的图标（单色 SVG）；登记处没有就是 undefined。 */
export async function fetchIcon(id: string): Promise<string | undefined> {
  const r = await fetch(new URL(`${id}.svg`, REGISTRY_URL), { signal: AbortSignal.timeout(15_000) });
  return r.ok ? r.text() : undefined;
}
/** 拿到过的图标留在内存里；没拿到的不记，下次再问。 */
export function iconStore(get: (id: string) => Promise<string | undefined>): (id: string) => Promise<string | undefined> {
  const kept = new Map<string, string>();
  return async (id) => {
    const svg = kept.get(id) ?? await get(id).catch(() => undefined);
    if (svg) kept.set(id, svg);
    return svg;
  };
}

/** 登记处 id → 元清单里的 id。kimi 的两个包命令都是 kimi；opencode-v2 是 opencode 的旧 id，不列。 */
const catalogOf = (registryId: string): BrainId | undefined =>
  registryId === 'kimi' ? 'kimi' : AGENTS.find((a) => a.registry === registryId)?.id;
const HIDDEN = new Set(['opencode-v2']);
// Claude、Codex、Pi 元带着自己的适配器，只认本机装的 CLI，不用登记处的包起。
const own = (e: RegistryEntry) => ['claude', 'codex', 'pi'].includes(catalogOf(e.id) ?? '');
const ARCH: Record<string, string> = { arm64: 'aarch64', x64: 'x86_64' };
const buildFor = `${platform.info.os === 'windows' ? 'windows' : process.platform}-${ARCH[process.arch] ?? process.arch}`;

export type RegistryContext = {
  /** 在 agentDirs 里找一个命令的绝对路径，找不到是 undefined。 */
  find(command: string): string | undefined;
  connected(id: BrainId): boolean;
  added: AddedAgent[];
  /** 能现下现装登记处的安装包（core 带着安装器）。 */
  install?: boolean;
};
type Launch = { via: string; command: string; args: string[]; env?: Record<string, string>; install?: AgentPackage };
/** 不经清单、能起的那条：npx、uvx、本机装着的二进制，最后是现下现装的安装包（install 有值，command 等装完再填）。都没有就是 undefined。 */
function launchOf(e: RegistryEntry, ctx: RegistryContext): Launch | undefined {
  const { npx, uvx, binary } = e.distribution;
  const npxPath = npx && ctx.find('npx');
  if (npx && npxPath) return { via: 'npx', command: npxPath, args: ['-y', npx.package, ...npx.args ?? []], ...(npx.env && { env: npx.env }) };
  const uvxPath = uvx && ctx.find('uvx');
  if (uvx && uvxPath) return { via: 'uvx', command: uvxPath, args: [uvx.package, ...uvx.args ?? []], ...(uvx.env && { env: uvx.env }) };
  const bin = binary?.[buildFor];
  const binPath = bin && ctx.find(basename(bin.cmd));
  if (bin && binPath) return { via: '本机', command: binPath, args: bin.args ?? [], ...(bin.env && { env: bin.env }) };
  // 没给校验值的不装；版本要当目录名，得是个干净的名字。
  if (ctx.install && bin?.sha256 && bin.archive?.startsWith('https://') && /^\w[\w.+-]*$/.test(e.version))
    return { via: '下载', command: '', args: bin.args ?? [], ...(bin.env && { env: bin.env }), install: { archive: bin.archive, sha256: bin.sha256, cmd: bin.cmd } };
  return undefined;
}
/** 对得上清单、本机装着的：加它就是连清单里那家。 */
export function catalogMatch(e: RegistryEntry, ctx: RegistryContext): BrainId | undefined {
  const id = catalogOf(e.id);
  const a = id && AGENTS.find((x) => x.id === id);
  return a && ctx.find(a.command) ? a.id : undefined;
}

export function registryView(entries: RegistryEntry[], ctx: RegistryContext): RegistryAgent[] {
  return entries.filter((e) => !HIDDEN.has(e.id)).map((e) => {
    const base = { id: e.id, name: e.name, version: e.version, description: e.description,
      ...(e.icon && { icon: iconPath(e.id) }), ...((e.website ?? e.repository) && { link: e.website ?? e.repository }) };
    const local = catalogMatch(e, ctx);
    if (local) return ctx.connected(local) ? { ...base, state: 'added' } : { ...base, state: 'ready', via: '本机' };
    if (ctx.added.some((a) => a.registry?.id === e.id)) return { ...base, state: 'added' };
    const launch = own(e) ? undefined : launchOf(e, ctx);
    return launch ? { ...base, state: 'ready', via: launch.via } : { ...base, state: 'missing' };
  });
}

/** 要现下现装的那家装什么；不用装的给 undefined。 */
export const installOf = (e: RegistryEntry, ctx: RegistryContext): AgentPackage | undefined => own(e) ? undefined : launchOf(e, ctx)?.install;
/** 照登记处现在的版本拼一条要存的定义；起不了（本该 missing）、或要装还没装（installed 是装好的可执行文件）的给 undefined。 */
export function addedFrom(e: RegistryEntry, ctx: RegistryContext, installed?: string): AddedAgent | undefined {
  const launch = own(e) ? undefined : launchOf(e, ctx);
  if (!launch || (launch.install && !installed)) return undefined;
  return { id: e.id, label: e.name, command: installed ?? launch.command, args: launch.args, ...(launch.env && { env: launch.env }),
    registry: { id: e.id, version: e.version } };
}
