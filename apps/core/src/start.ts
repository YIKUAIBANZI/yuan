import { dispatchMail, gmailReady, transport } from './agent-bridge/transport.ts';
import { reviewPair } from './agent-bridge/batch.ts';
import { evidenceTools } from './agent-bridge/evidence.ts';
import { mountBridge, reviewNext } from './agent-bridge/desk.ts';
import { Timers } from './timers.ts';
import { TaskPanel } from './ledger/task-panel.ts';
import { execFile } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { loadConfig, loadYamlConfig, watchdogSchema } from './config.ts';
import { BOARD_HOST, OAUTH_CALLBACK_PATH } from './http/board.ts';
import { clearPairCode } from './pairing.ts';
import { createHttpApp, isLoopback, StreamHub } from './http/server.ts';
import { createMemoryApp, isMemoryPath } from './http/memory.ts';
import type { WorkerAdapter } from '@yuan/shared';
import { EffectDispatcher } from './ledger/effects.ts';
import { ensureV1Layout } from './init.ts';
import { reconcileLedger } from './ledger/reconcile.ts';
import { dailyRetention } from './ledger/retention.ts';
import { AcpAdapter } from './workers/acp-adapter.ts';
import type { AgentCommand } from './workers/acp-adapter.ts';
import { loadWorkers, providerWorkers } from './workers/registry.ts';
import { Bots } from './bots/service.ts';
import { dealLooks } from './bots/store.ts';
import { botBrainTools } from './bots/brain-tool.ts';
import { botPulseTools } from './bots/pulse-tool.ts';
import { Routines, routineTools } from './bots/routines.ts';
import { botKitTools, botTools } from './bots/tool.ts';
import { sideTools } from './conversations/tool.ts';
import { mountActivities } from './http/activities.ts';
import { mountBots, mountFollow, mountRoutines } from './http/bots.ts';
import { WorkerRunner } from './workers/runner.ts';
import { Ledger } from './ledger/db.ts';
import { MemoryWriter } from './memory/writer.ts';
import { syncArchiveIndex } from './memory/search-index.ts';
import { recordRedactions } from './ledger/redactions.ts';
import { reconcile } from './agent/reconcile.ts';
import { Yuan } from './agent/yuan.ts';
import { channelSecret, keychainBlob } from './secrets.ts';
import type { BlobStore, ModelKeys, RunSecurity } from './secrets.ts';
import { cleanupOrphanTmp } from './workers/tmp-cleanup.ts';
import { pruneAgentSessions } from './workers/agent-sessions.ts';
import { startLane } from './memory/lane.ts';
import { logFailure, logMemory, logTmpCleanup, pruneLogs } from './log.ts';
import { sweepEpisodes } from './episodes/episodes.ts';
import { scanEdits } from './feedback/index.ts';
import { dbWritable, healthReport } from './health.ts';
import { Watchdog } from './watchdog/watchdog.ts';
import { backedUpToday, backupInCore, createBackup } from './ops/backup.ts';
import { createPushExecutor } from './ops/push.ts';
import { executorFor, registerApprovalExecutor } from './ledger/approval-executors.ts';
import { readArchiveLines, zonedTimestamp } from './memory/archive.ts';
import { rollupDay } from './metrics/report.ts';
import { pruneCalls, quotaSample } from './metrics/calls.ts';
import { noteMonth } from './metrics/month.ts';
import { mountMetrics } from './http/metrics.ts';
import { acceptInput } from './agent/input.ts';
import { dispatchMessage, type CommandDispatchDeps } from './commands/dispatch.ts';
import { handTools } from './agent/hands/index.ts';
import { searchWeb } from './agent/hands/search.ts';
import { scheduleTools } from './agent/tools/schedule.ts';
import { skillTools } from './agent/skills.ts';
import { openMcp, type Builtin, type McpHub } from './agent/mcp.ts';
import type { BrowserWindow } from './agent/mcp-browser.ts';
import type { ChromeDesk } from './chrome/desk.ts';
import type { Profiles } from './chrome/profiles.ts';
import type { CatalogEntry } from './agent/mcp-catalog.ts';
import { EXTERNAL_TOOL_ACTION, externalToolExecutor } from './workers/worker-tools.ts';
import { Phones } from './phone/phones.ts';
import { mountPulse } from './http/pulse.ts';
import { mountIntro } from './http/intro.ts';
import { Intro } from './intro/run.ts';
import { introTools } from './agent/tools/intro.ts';
import { mountSchedules } from './http/schedules.ts';
import { mountRecents } from './http/recents.ts';
import { mountSuggestions } from './http/suggestions.ts';
import { mountSkills } from './http/skills.ts';
import { mountVersions } from './http/versions.ts';
import { syncPromptReleases } from './memory/consolidate.ts';
import { mountLearned } from './dream/http.ts';
import { mountTaste } from './taste/http.ts';
import { syncTastePrompt } from './taste/job.ts';
import { draftSkills, syncSkillCandidatesPrompt } from './agent/skill-growth.ts';
import { syncImprovePrompt } from './rsi/index.ts';
import { startScheduler } from './scheduler/scheduler.ts';
import { startFollow, type Follow } from './pulse/follow.ts';
import { startPulse, type Pulse } from './pulse/pulse.ts';
import type { Scheduler } from './scheduler/scheduler.ts';
import { ChannelManager, type ChannelFactory } from './channels/manager.ts';
import { createGateway } from './channels/gateway.ts';
import { transcriber } from './channels/transcribe.ts';
import { createSender, wireTyping } from './channels/sender.ts';
import { createTelegram } from './channels/telegram.ts';
import { createFeishu } from './channels/feishu.ts';
import { createWeixin } from './channels/weixin.ts';
import { createWhatsapp } from './channels/whatsapp.ts';
import { mountChannels, type ChannelApis } from './http/channels.ts';
import { mountAgentPage } from './http/agent-page.ts';
import { skillsOverview, syncSkillReleases } from './agent/skills.ts';
import { emitInbox } from './ledger/inbox.ts';
import { mountBrain, type BrainDesk } from './http/brain.ts';
import { mountConversations } from './http/conversations.ts';
import { mountArchive } from './http/archive.ts';
import { Conversations } from './conversations/service.ts';
import { DirectAgents } from './direct/run.ts';
import { catalogCache } from './workers/models.ts';
import { brainOrder, HEALTH_EVERY_MS } from './agent/brain/chain.ts';
import type { WorkersRegistry } from './workers/registry.ts';
import { mountFolders } from './http/folders.ts';
import { originTools } from './agent/tools/origins.ts';
import { settingTools } from './agent/tools/settings.ts';
import { deepseekBalance } from './agent/brain/balance.ts';
import { quotaTools } from './agent/tools/quota.ts';
import { mountSettings } from './settings/http.ts';
import { startKeepAwake } from './settings/mac.ts';
import { applySettings, getPermissionPolicy, getSetting, type Live } from './settings/store.ts';
import { fakeDesktop } from './platform/fake.ts';
import { platform, type DesktopPort } from './platform/index.ts';
import { BrainPermits } from './agent/brain/permits.ts';
import { agentDirs, bundledCodex, findIn, loadAgents, makeAgent, scanAgents } from './agent/brain/catalog.ts';
import { agentRegistry, fetchIcon, fetchRegistry, iconStore } from './agent/brain/registry.ts';
import { agentInstaller } from './agent/brain/install.ts';
import type { AgentShelf, CliBrains } from './agent/brain/chain.ts';
import type { CliBrainOptions } from './agent/brain/claude.ts';
import type { BrainProvider } from './agent/brain/types.ts';
import type { BrainId } from '@yuan/shared';

// WhatsApp 靠 baileys，它的依赖 libsignal 是 GPL，装给别人的包里不带；没有它就没有这个渠道。
const hasWhatsapp = existsSync(new URL('../node_modules/baileys', import.meta.url));

// Windows 重启后很快又用到同样的小编号：锁里那个 pid 活着，却早已是别的程序。
const reused = (pid: number) => platform.info.os === 'windows' && !/\bnode(?:\.exe)?\b/i.test(platform.proc.commandOf(pid) ?? 'node');

export function takeLock(dataDir: string): () => void {
  const file = join(dataDir, 'run/core.lock');
  let fd: number;
  try { fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw new Error('无法获取 core 锁，请先运行 yuan init', { cause: error });
    const pid = Number(readFileSync(file, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('core 锁内容无效，请检查 run/core.lock', { cause: error });
    let stale: boolean;
    try { process.kill(pid, 0); stale = reused(pid); }
    catch (probeError) { stale = probeError instanceof Error && 'code' in probeError && probeError.code === 'ESRCH'; }
    if (stale) { unlinkSync(file); return takeLock(dataDir); }
    throw new Error('已有 core 正在运行', { cause: error });
  }
  const ino = fstatSync(fd).ino;
  try { writeSync(fd, `${process.pid}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return () => {
    try { if (statSync(file).ino === ino) unlinkSync(file); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  };
}

/** 主人全局的 git 署名；没配、没装 git 就是空的。同一项写了几遍时和 git 一样认最后一个。 */
const globalGitUser = (env: NodeJS.ProcessEnv) => new Promise<Map<string, string>>((done) => {
  execFile('git', ['config', '--global', '-z', '--get-regexp', '^user\\.(name|email)$'], { env, encoding: 'utf8', timeout: 10000 }, (_error, stdout) =>
    done(new Map(stdout.split('\0').map((line) => { const [key = '', ...value] = line.split('\n'); return [key, value.join('\n').trim()]; }))));
});

type CoreOptions = {
  dataDir: string; env: NodeJS.ProcessEnv; runSecurity?: RunSecurity; retryDelaysMs?: number[];
  workerAdapter?: WorkerAdapter; workerCommand?: AgentCommand; effectBackoffMs?: number[]; cancelGraceMs?: number;
  streamIdleTimeoutMs?: number; port?: number; output?: (text: string) => void;
  orphanTmpRoot?: string;
  /** 每天闲置备份的检查间隔，默认 60 秒；测试可调短。 */
  backupIntervalMs?: number;
  draftIntervalMs?: number;
  /** 渠道适配器；测试传假平台，Vitest 下默认一个都不起。 */
  channels?: ChannelFactory[];
  /** 看板上填的渠道密钥拿去哪验；测试和看板 e2e 指到假平台，不给就是真的。 */
  channelApis?: ChannelApis;
  /** 前台本机 agent；测试传假的，同名的盖过按清单造的。传了它或在 Vitest 下，默认不扫本机、不造真的。 */
  brains?: (base: CliBrainOptions) => CliBrains;
  /** 按 id 造一家，看板点「连上」和启动时排在次序里的都走它；测试拿它连假 agent。 */
  makeBrain?: (id: BrainId, base: CliBrainOptions) => BrainProvider | undefined;
  /** 在哪些目录找 agent 的可执行文件；测试给临时目录。 */
  agentDirs?: string[];
  /** 「添加提供方」页从哪拉 ACP 登记处的名单；测试和看板 e2e 给假的。不给时 Vitest 和假 agent 下是空名单，否则连真登记处。 */
  agentRegistry?: () => Promise<unknown>;
  /** 按登记处 id 取图标的 SVG；不给时和登记处一样，假大脑模式下一个都不取。 */
  agentIcon?: (id: string) => Promise<string | undefined>;
  /** 下登记处的安装包；测试给假的。不给时假大脑模式下一律下不了，否则是真的 fetch（10 分钟超时）。 */
  agentDownload?: (url: string) => Promise<Response>;
  /** 模型页自己加的模型的密钥存哪；测试和看板 e2e 传内存替身，不给就是真钥匙串。 */
  modelKeys?: ModelKeys;
  /** 连接器的令牌存哪、目录用哪张；测试和看板 e2e 传内存替身和假目录，不给就是真钥匙串和 CATALOG。 */
  mcpSecrets?: BlobStore;
  mcpCatalog?: CatalogEntry[];
  /** 问登录的是哪个邮箱的地址；换了目录不给就不问。 */
  mcpProfileUrl?: string;
  /** core 自带的连接器；只有真入口（yuan start）给，不给就一个都不起。给的是函数：自带的要按账本里的设置判。 */
  mcpBuiltins?: (ledger: Ledger) => Builtin[];
  /** 浏览器页的登录窗口，和自带浏览器的闸门是同一个；只有真入口给。 */
  browserWindow?: BrowserWindow;
  /** 主人自己的 Chrome：扩展从 core 的端口连进来；只有真入口给。 */
  chrome?: ChromeDesk;
  /** 「元的浏览器」能选的本机 Profile，和上面那台共用扩展的线；只有真入口给。 */
  profiles?: Profiles;
  /** 从元.app 点的网页登录完了，把它叫回前台；只有真入口给。 */
  front?: () => void;
  /** 搜连接器用的 MCP 登记处；测试和看板 e2e 给假的，不给就是官方那个。 */
  mcpRegistry?: string;
  /** 碰这台电脑桌面的口子（开机自启、不休眠、选文件夹、打开文件）；测试和看板 e2e 传假的，Vitest 下默认就是假的。 */
  desktop?: DesktopPort;
  /** 每日指标汇总、额度到点续做用的钟，和每日汇总的检查间隔；测试传假钟、调短间隔。 */
  now?: () => Date;
  dailyIntervalMs?: number;
};
export async function createCore(options: CoreOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const { dataDir, env, runSecurity, retryDelaysMs, streamIdleTimeoutMs, output = console.log } = options;
  const config = loadConfig(join(dataDir, 'config/yuan.yaml'));
  // 旧数据目录升级后可能还没有 watchdog.yaml：缺文件按 SPEC §5.4 默认值运行并提示补 init；文件存在但写坏仍拒绝启动。
  const watchdogFile = join(dataDir, 'config/watchdog.yaml');
  const watchdogConfig = existsSync(watchdogFile) ? loadYamlConfig(watchdogFile, watchdogSchema) : watchdogSchema.parse({});
  if (!existsSync(watchdogFile)) output('巡检配置缺失，已按默认阈值运行；运行 yuan init 可补齐配置文件');
  const workers = loadWorkers(join(dataDir, 'config/workers.yaml'));
  const release = takeLock(dataDir);
  let ledger: Ledger | undefined;
  let yuan: Yuan | undefined;
  let runner: WorkerRunner | undefined;
  let dispatcher: EffectDispatcher | undefined;
  let server: ServerType | undefined;
  let lane: ReturnType<typeof startLane> | undefined;
  let scheduler: Scheduler | undefined;
  let pulse: Pulse | undefined;
  let follow: Follow | undefined;
  let bots: Bots | undefined;
  let routines: Routines | undefined;
  let phones: Phones | undefined;
  let intro: Intro | undefined;
  let conversations: Conversations | undefined;
  let channels: ChannelManager | undefined;
  const hub = new StreamHub();
  const timers = new Timers((type, text) => logMemory(dataDir, config.timezone, { type, text }));
  const stopDrafting = new AbortController();
  let watchdog: Watchdog | undefined;
  let mcp: McpHub | undefined;
  let direct: DirectAgents | undefined;
  let brainDesk: BrainDesk | undefined;
  let stopKeepAwake: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    timers.stop();
    stopDrafting.abort();
    watchdog?.stop();
    stopKeepAwake?.();
    scheduler?.stop();
    pulse?.stop();
    follow?.stop();
    const errors: unknown[] = [];
    const safely = async (task: () => unknown) => { try { await task(); } catch (error) { errors.push(error); } };
    await safely(() => lane?.stop());
    await safely(() => timers.settled('skill_draft'));
    await safely(() => channels?.stop());
    phones?.stop();
    await safely(() => options.browserWindow?.close());
    options.profiles?.close();
    await safely(() => options.chrome?.close());
    hub.close();
    await safely(() => yuan?.close());
    await safely(() => timers.settled('bridge_mail'));
    await safely(() => timers.settled('bridge_review'));
    await safely(() => direct?.close());
    await safely(() => mcp?.close());
    const effectsClosed = dispatcher?.close();
    await safely(() => runner?.close());
    await safely(() => effectsClosed);
    if (server) {
      const activeServer = server;
      const finished = new Promise<void>((resolve, reject) => activeServer.close((error) => error ? reject(error) : resolve()));
      if ('closeAllConnections' in activeServer) activeServer.closeAllConnections();
      await safely(() => finished);
    }
    await safely(() => ledger?.close()); await safely(release);
    if (errors.length) throw new AggregateError(errors, '退出时存在未确认的操作，请检查运行日志');
  })();
  try {
    clearPairCode(dataDir);
    // 起 git 要几十毫秒，和下面开账本、对流水同时走。
    const gitUser = globalGitUser(env);
    ensureV1Layout(dataDir);
    // 迁移前先备份；备份没做成就不升级账本，启动失败要大声（不带着没备份的升级继续跑）。
    ledger = new Ledger(dataDir, { beforeMigrate: (db) => {
      try { createBackup({ dataDir, timezone: config.timezone, reason: 'pre_migration', db }); }
      catch (error) {
        const text = error instanceof Error ? error.message : '备份没做成';
        logMemory(dataDir, config.timezone, { type: 'backup_failed', reason: 'pre_migration', text });
        throw new Error(`升级账本前的备份没做成，没有升级：${text}`, { cause: error });
      }
    } });
    // 主人在设置里改过的值盖过 yaml：要赶在任何人读配置之前。
    const live: Live = { config, workers, watchdog: watchdogConfig };
    applySettings(ledger, live);
    const desktop = options.desktop ?? (process.env.VITEST ? fakeDesktop() : platform.desktop({ dataDir, env }));
    const show = (how: 'folder' | 'reveal') => (path: string) => { void desktop.open[how](path).catch((error: unknown) => logFailure(dataDir, config.timezone, 'open_failed', error, { path })); };
    const activeLedgerForBeat = ledger;
    const pruned = pruneLogs(dataDir, config.timezone);
    if (pruned.removed.length || pruned.errors.length) logMemory(dataDir, config.timezone, { type: 'log_cleanup', removed: pruned.removed, errors: pruned.errors });
    if (pruned.errors.length) output('旧日志清理失败，请检查 logs 目录');
    const heartbeat = () => {
      const file = join(dataDir, 'run/heartbeat');
      // db_writable 让 yuan status 不连端口也能看到数据库是否可写。
      const writable = activeLedgerForBeat ? dbWritable(activeLedgerForBeat, dataDir) : false;
      writeFileSync(`${file}.tmp`, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, db_writable: writable }) + '\n', { mode: 0o600 });
      platform.files.rename(`${file}.tmp`, file);
    };
    // 头一拍写不进去就别启动。
    heartbeat();
    timers.start('heartbeat', { everyMs: 30_000, run: heartbeat,
      failed: () => { logMemory(dataDir, config.timezone, { type: 'heartbeat_error', reason: '心跳写入失败' }); output('心跳写入失败，请检查运行日志'); } });
    // 单独注入启动清扫根，不改变工人 TMPDIR 的测试机制；Vitest 默认也绝不扫描真的临时目录。
    const orphanTmpRoot = options.orphanTmpRoot ?? (process.env.VITEST ? join(dataDir, 'run/orphan-tmp') : platform.files.tmpRoot());
    logTmpCleanup(dataDir, config.timezone, cleanupOrphanTmp(ledger, orphanTmpRoot));
    const oldSessions = pruneAgentSessions(ledger, dataDir);
    if (oldSessions) logMemory(dataDir, config.timezone, { type: 'agent_session_cleanup', removed: oldSessions });
    const activeLedger = ledger;
    const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone, heldoutDir: join(env.HOME ?? homedir(), 'yuan-eval/heldout'),
      home: env.HOME, closeBrains: async () => { await yuan?.chain.closeSessions(); await direct?.reapAll(); },
      onRedact: (id, source, hits) => recordRedactions(activeLedger, id, source, hits) });
    reconcile(dataDir, config.agent.device_id, ledger);
    // 头一次要把旧流水整个建进索引，放在启动时，第一次搜就不用等。
    syncArchiveIndex(ledger);
    syncPromptReleases(ledger);
    syncTastePrompt(ledger);
    syncSkillCandidatesPrompt(ledger);
    syncImprovePrompt(ledger);
    syncSkillReleases(ledger, dataDir);
    if (!isLoopback(config.http.bind)) throw new Error('M1 只允许监听回环地址');
    // 假设：全局身份读不到时，用明确的本地工人身份，不猜 Banz 的身份。
    const git = await gitUser;
    const identity = { name: git.get('user.name') || 'YUAN Worker', email: git.get('user.email') || 'yuan-worker@localhost' };
    const permits = new BrainPermits(ledger, { onChange: () => hub.publish({ type: 'brain.changed', data: {} }) });
    permits.expireStale();
    const policy = () => live.policy ?? getPermissionPolicy(activeLedger);
    runner = new WorkerRunner({ config, runSecurity, identity, ledger, dataDir, workers, env, adapter: options.workerAdapter ?? new AcpAdapter({ env, dataDir, command: options.workerCommand, apiModel: async (id) => yuan ? yuan.apiModel(id) : null }),
      emit: (event) => { hub.publish(event); yuan?.refreshStatus(); }, wakeRouter: () => { queueMicrotask(() => yuan?.report(Date.now())); }, wakeEffects: () => { queueMicrotask(() => dispatcher?.kick()); }, workerEvent: () => watchdog?.runOnce(), cancelGraceMs: options.cancelGraceMs, externalTools: () => mcp, apiModels: () => yuan?.apiModels() ?? [], catalogs: () => yuan?.catalogs, approve: permits.approve, policy });
    const activeRunner = runner;
    // 推送只由 core 执行（ADR-040）；测试可能已注册假执行器，不覆盖。
    if (!executorFor('push')) registerApprovalExecutor('push', createPushExecutor({ workers: () => workers }));
    if (!executorFor(EXTERNAL_TOOL_ACTION)) registerApprovalExecutor(EXTERNAL_TOOL_ACTION, externalToolExecutor(() => mcp));
    const log = (text: string) => logMemory(dataDir, config.timezone, { type: 'channel', text });
    const activeChannels = channels = new ChannelManager({ ledger, dataDir, emit: (event) => hub.publish(event), log,
      factories: options.channels ?? (process.env.VITEST ? [] : [
        () => createTelegram({ env, ...(runSecurity && { runSecurity }), proxy: config.proxy }),
        () => createFeishu({ env, ...(runSecurity && { runSecurity }) }),
        () => createWeixin(),
        ...(hasWhatsapp ? [() => createWhatsapp({ proxy: config.proxy })] : []),
      ]), missing: hasWhatsapp ? [] : ['whatsapp'] });
    const sendToChannel = createSender({ ledger, manager: activeChannels, emit: (event) => hub.publish(event), log });
    dispatcher = new EffectDispatcher({ ledger, execute: async (effect) => {
        // 看板先开、外部工具后到：派活和执行批准的动作要等它们，不然工人少带工具。
        await mcp?.ready;
        return effect.kind === 'channel_send' ? sendToChannel(effect) : activeRunner.execute(effect);
      },
      onFailed: (effect, reason) => { if (effect.kind !== 'channel_send') activeRunner.effectFailed(effect, reason); }, log: (entry) => logMemory(dataDir, config.timezone, entry),
      onDone: (effect) => { if (effect.kind !== 'channel_send') activeRunner.update((JSON.parse(effect.payload) as { ticketId: string }).ticketId); }, backoffMs: options.effectBackoffMs });
    // 工人表随模型页的提供方现算：连上、断开、停用、加删 API 模型，各处下一次读就是新的。
    // 要在对账之前装好：对账重排的票可能在元建好之前就被派出去，那时读到空表会被判成「工人不在了」。
    Object.defineProperty(workers, 'workers', { get: () => providerWorkers(brainOrder(activeLedger.db).filter(id => !(getSetting(activeLedger, 'brain.off') ?? []).includes(id)), yuan?.apiModels().map(m => m.id) ?? [], workers.claude) });
    reconcileLedger({ ledger, notify: runner.report, canSwitch: runner.canSwitch });
    watchdog = new Watchdog({ ledger, config: watchdogConfig, bashAllow: workers.bash_allow, log: entry => logMemory(dataDir, config.timezone, entry), wakeEffects: () => queueMicrotask(() => dispatcher?.kick()), updated: id => activeRunner.update(id), settling: id => activeRunner.settling(id), reconnect: id => activeRunner.reconnect(id) });
    watchdog.start();
    const botsChanged = () => hub.publish({ type: 'bots.changed', data: {} });
    lane = startLane({ dataDir, config, ledger, writer, env, runSecurity, botsChanged });
    const activeLane = lane;
    // 回调地址按实际监听的端口取；绑端口之前（启动时连已授权的服务）退回配置的端口。
    let bound = 0;
    options.profiles?.start({ ledger, chrome: desktop.chrome, port: () => bound, log: (entry) => logMemory(dataDir, config.timezone, entry) });
    mcp = openMcp({ dataDir, env, log: (entry) => logMemory(dataDir, config.timezone, { type: 'mcp', ...entry }), approve: permits.approve,
      openUrl: (url) => desktop.open.url(url),
      callbackUrl: () => `http://localhost:${bound || (options.port ?? config.http.port)}${OAUTH_CALLBACK_PATH}`,
      changed: () => hub.publish({ type: 'settings.changed', data: { key: 'mcp' } }),
      pushDenied: () => policy().rules.push === 'deny',
      ...(options.mcpSecrets && { secrets: options.mcpSecrets }), ...(options.mcpCatalog && { catalog: options.mcpCatalog }),
      ...(options.mcpProfileUrl && { profileUrl: options.mcpProfileUrl }),
      builtins: options.mcpBuiltins?.(ledger) ?? [] });
    const activeMcp = mcp;
    const brainOptions = { dataDir, db: ledger.db, env, approve: permits.approve, policy };
    const fake = Boolean(options.brains || process.env.VITEST);
    const dirs = options.agentDirs ?? (fake ? [] : agentDirs(env));
    loadAgents(ledger.db);
    const scan = () => {
      const m = scanAgents(dirs);
      const codex = !fake && !options.agentDirs ? bundledCodex() : undefined;
      if (codex) m.set('codex', codex);
      return m;
    };
    let found = scan();
    const make = options.makeBrain ?? (fake ? () => undefined : (id: BrainId, base: CliBrainOptions) => makeAgent(id, base, found.get(id)));
    const agents: AgentShelf = { installed: () => [...found.keys()], rescan: () => { found = scan(); }, make: (id) => make(id, brainOptions),
      path: (id) => found.get(id), find: (command) => findIn(dirs, command) };
    const registry = agentRegistry(options.agentRegistry ?? (fake ? async () => ({ agents: [] }) : fetchRegistry));
    const icon = iconStore(options.agentIcon ?? (fake ? async () => undefined : fetchIcon));
    const installer = agentInstaller({ dir: join(dataDir, 'agents'), download: options.agentDownload
      ?? (fake ? async () => { throw new Error('测试里不下载'); } : (url) => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) })) });
    // 看板和大脑工具共用同一次现读；调用时元已建好。
    const quota = async () => {
      const results = await Promise.allSettled(Object.values(activeYuan.chain.brains).map(async (brain) => {
        if (!brain?.readQuota) return;
        for (const q of await brain.readQuota()) quotaSample(activeLedger, { who: `brain:${brain.id}`, ...q });
      }));
      // 读数会放开被额度挡住的工人：叫看板重拉工人表。
      hub.publish({ type: 'brain.changed', data: {} });
      // 一家失败也等其余读完，工具降级时仍能带上别家刚取到的样本。
      const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []);
      if (errors.length) throw new Error(errors.join('；'));
    };
    yuan = new Yuan({ brains: options.brains?.(brainOptions) ?? {}, agents, ...(options.modelKeys && { modelKeys: options.modelKeys }), workers, wakeEffects: () => dispatcher?.kick(), taskUpdated: (id) => runner?.update(id), externalTools: () => mcp?.catalog() ?? [], toolsReady: () => activeMcp.toolsReady,
      turnOver: (id) => { activeMcp.release(id); for (const desk of [options.chrome, options.profiles?.desk]) void desk?.end(id).catch((error: unknown) => logMemory(dataDir, config.timezone, { type: 'chrome_tidy_failed', text: error instanceof Error ? error.message : String(error) })); }, dataDir, config, ledger, writer, env, runSecurity, retryDelaysMs, streamIdleTimeoutMs, consolidateNow: () => activeLane.consolidateNow(), emit: (event) => { hub.publish(event); if (event.type === 'chat.done') hub.publish({ type: 'conversations.changed', data: {} }); },
      direct: (id) => direct?.kick(id), approve: permits.approve, policy,
      // 日程工具要 scheduler，scheduler 又要元的回调：工具在每轮开头才拼，那时 scheduler 已经起来了。
      toolFactories: [handTools, skillTools({ ledger, config, env, runSecurity, botsChanged }), mcp.tools, quotaTools({ ledger: activeLedger, live, env, apiModels: () => activeYuan.apiModels(), quota }), (env) => scheduler ? scheduleTools({ ledger: activeLedger, config, scheduler, botsChanged })(env) : [],
        // bots 要元的模型和停一轮、对话列表要元的状态，都在元之后才建；同上，工具每轮开头才拼。
        (env) => bots ? [...botTools(bots)(env), ...botKitTools(bots)(env), ...botPulseTools(bots)(env)] : [], (env) => routines ? routineTools(routines)(env) : [], (env) => bots ? botBrainTools(bots, () => brainDesk)(env) : [], (env) => conversations ? sideTools(conversations)(env) : [], (env) => intro ? introTools(intro)(env) : [], settingTools({ ledger: activeLedger, live, emit: (event) => hub.publish(event), brain: () => brainDesk }), originTools({ ledger: activeLedger, watchdog: watchdogConfig })] });
    const activeYuan: Yuan = yuan;
    const activeWriter = writer;
    // 直连对话按工人起本机 agent：同一套进程环境、命令垫片和放开档的权限应答。
    direct = new DirectAgents({ ledger, writer, config, dataDir, env, identity, adapter: options.workerAdapter ?? new AcpAdapter({ env, dataDir, command: options.workerCommand, ownFolder: true }),
      emit: (event) => { hub.publish(event); if (event.type === 'chat.done') hub.publish({ type: 'conversations.changed', data: {} }); },
      memory: () => activeYuan.memoryInput(), fill: (owner, reply) => activeYuan.fillLater(owner, reply), down: (id) => activeYuan.chain.isDown(id), approve: permits.approve, policy });
    // 对话列表要的型号：按「这家 agent 当工人」去模型页那一家的列表里取。
    const roster = { workers: new Proxy({}, { get: (_, id) => ({ adapter: 'acp', agent: id }) }) } as unknown as WorkersRegistry;
    dealLooks(ledger.db);
    const activeBots = bots = new Bots({ ledger, dataDir, workers, model: (system, prompt) => activeYuan.conclusionModel(system, prompt), stop: (conv) => activeYuan.stop('web', conv), wake: () => activeYuan.kick(), servers: () => (mcp?.servers() ?? []).filter((s) => !('builtin' in s.spec)),
      ticketsChanged: (ids) => { for (const id of ids) runner?.update(id); activeYuan.kick(); }, emit: (event) => hub.publish(event) });
    const directCatalog = catalogCache(() => roster, { brains: () => activeYuan.chain.brains, apiModels: () => [] }, HEALTH_EVERY_MS);
    const convs = conversations = new Conversations({ ledger, writer, config, dataDir, yuan, direct, bots: activeBots, emit: (event) => hub.publish(event),
      catalogs: directCatalog });
    const activeScheduler = scheduler = startScheduler({ ledger, config, hub, yuan,
      accept: (input) => acceptInput({ writer: activeWriter, ledger: activeLedger, yuan: activeYuan }, input) });
    const activeRoutines = routines = new Routines({ ledger, timezone: config.timezone, scheduler: activeScheduler,
      accept: (input) => acceptInput({ writer: activeWriter, ledger: activeLedger, yuan: activeYuan }, input), emit: (event) => hub.publish(event) });
    const activePulse = pulse = startPulse({ ledger, dataDir, timezone: config.timezone, yuan, hub,
      accept: (input) => acceptInput({ writer: activeWriter, ledger: activeLedger, yuan: activeYuan }, input),
      // 每家请求自带超时，后台这一拍不另外取消。
      search: async (q) => (await searchWeb(q, { config, hostEnv: env, ...(runSecurity && { runSecurity }) }, new AbortController().signal)).hits });
    const activeFollow = follow = startFollow({ ledger, dataDir, timezone: config.timezone, yuan, hub,
      accept: (input) => acceptInput({ writer: activeWriter, ledger: activeLedger, yuan: activeYuan }, input) });
    const activeIntro = intro = new Intro({ ledger, writer, dataDir, home: env.HOME ?? homedir(), timezone: config.timezone, deviceId: config.agent.device_id, report: config.report,
      workers, status: activeYuan.workerContext(), chain: activeYuan.chain, mcp: () => activeMcp,
      accept: (input) => acceptInput({ writer: activeWriter, ledger: activeLedger, yuan: activeYuan }, input),
      updated: (id) => activeRunner.update(id), wake: () => dispatcher?.kick(), emit: (event) => hub.publish(event) });
    const commandExtras: Pick<CommandDispatchDeps, 'live' | 'brain' | 'taskUpdated' | 'stopConv' | 'externalTools'> = {
      live,
      brain: () => brainDesk,
      taskUpdated: (id) => activeRunner.update(id),
      stopConv: (conv) => direct?.state(conv) === 'running' ? direct.stop(conv) : activeYuan.stop('web', conv),
      externalTools: () => activeMcp.catalog(),
    };
    const commandDeps: CommandDispatchDeps = {
      dataDir, config, ledger: activeLedger, writer: activeWriter, yuan: activeYuan,
      emit: (event) => hub.publish(event), workers: () => workers, catalogs: activeYuan.catalogs,
      wakeEffects: () => dispatcher?.kick(), ...commandExtras,
    };
    const mailTransport=transport(activeMcp,dataDir,text=>logMemory(dataDir,config.timezone,{type:'bridge',text}));
    // 中继只有一台、正在用，测试里起的元不连它。
    if(fake)mailTransport.relay=async()=>{throw Error('测试不连真中继');};
    let recoverMail=true;
    timers.start('bridge_mail', { everyMs: 5000, unref: true,
      run: async () => { await dispatchMail(dataDir,mailTransport,recoverMail); recoverMail=false; },
      failed: () => logMemory(dataDir,config.timezone,{type:'bridge_mail_failed'}) });
    timers.start('bridge_review', { everyMs: 10_000, unref: true,
      run: async () => {
        const model = (system: string, prompt: string) => activeYuan.conclusionModel(system,prompt);
        await reviewPair(dataDir, { model, timezone: config.timezone, ...evidenceTools({ config, hostEnv: env, ...(runSecurity && { runSecurity }) }),
          ready: (scope,turn) => activeYuan.externalReady(scope,turn),
          publish: (scope,turn,body,files) => activeYuan.publishExternal(scope,turn,body,files) });
        await reviewNext(dataDir,model);
      },
      // 出错原文可能带着外部回复，只记出过错。
      failed: () => logMemory(dataDir, config.timezone, { type: 'bridge_review_failed' }) });
    if (config.phone) phones = new Phones({ relay: config.phone.relay, key: () => channelSecret('relay-key', { env, ...(runSecurity && { runSecurity }) }), ledger, secrets: keychainBlob({ env, ...(runSecurity && { runSecurity }) }),
      port: () => bound, changed: () => hub.publish({ type: 'settings.changed', data: { key: 'devices' } }), log: (text) => logMemory(dataDir, config.timezone, { type: 'phone', text }) });
    const app = createHttpApp({ dataDir, config, ledger, writer, yuan, hub, convs, port: () => bound, wakeEffects: () => dispatcher?.kick(), revoked: (id) => phones?.revoked(id), commands: commandExtras,
      health: () => healthReport({ dataDir, ledger: activeLedger, lastModelCall: () => activeYuan.lastModelCall, runningWorkers: () => activeRunner.activeCount }),
      mount: (a) => { mountSkills(a, { dataDir, ledger: activeLedger, botsChanged }); mountTaste(a, { ledger: activeLedger, timezone: config.timezone }); mountLearned(a, { ledger: activeLedger, dataDir, writer: activeWriter }); mountVersions(a, { dataDir, ledger: activeLedger }); mountMetrics(a, { ledger: activeLedger }); a.get('/lab/skills', (c) => c.html(readFileSync(fileURLToPath(new URL('../lab/skills.html', import.meta.url)), 'utf8'))); mountSchedules(a, { ledger: activeLedger, scheduler: activeScheduler, timezone: config.timezone }); mountPulse(a, { ledger: activeLedger, live, emit: (event) => hub.publish(event), pulse: activePulse }); mountIntro(a, { intro: activeIntro }); mountRecents(a, { ledger: activeLedger, timezone: config.timezone }); mountSuggestions(a, { ledger: activeLedger, emit: (event) => hub.publish(event) }); mountChannels(a, { ledger: activeLedger, manager: activeChannels, security: { env, ...(runSecurity && { runSecurity }) }, proxy: config.proxy, apis: options.channelApis, log }); mountAgentPage(a, { reveal: show('reveal'), openDir: show('folder'), dataDir, config, ledger: activeLedger, emit: (event) => hub.publish(event), skills: () => skillsOverview(dataDir, activeLedger).live.map(({ name, description, version }) => ({ name, description, ...(version !== undefined && { version }) })) });
        brainDesk = mountBrain(a, { chain: activeYuan.chain, models: activeYuan.models, permits, ledger: activeLedger, live, security: { env, ...(runSecurity && { runSecurity }) }, registry, icon, installer,
          modelsChanged: (id, list) => {
            directCatalog.replace(id, list); activeYuan.catalogs.replace(id, list);
            hub.publish({ type: 'conversations.changed', data: {} });
          },
          warm: () => { void activeYuan.warm(activeLedger.lastVia()).catch((error: unknown) => logMemory(dataDir, config.timezone, { type: 'brain_warm_failed', text: error instanceof Error ? error.message : String(error) })); },
          changed: () => { hub.publish({ type: 'brain.changed', data: {} }); activeYuan.retryWaiting(); activeYuan.kick(); } });
        mountFolders(a, { folders: desktop.folders, ledger: activeLedger });
        mountConversations(a, convs);
        mountBots(a, activeBots, show('folder'));
        mountFollow(a, activeBots, activeFollow);
        mountActivities(a, { ledger: activeLedger, emit: (event) => hub.publish(event) });
        mountRoutines(a, activeRoutines);
        mountBridge(a, dataDir, () => gmailReady(activeMcp));
        mountArchive(a, { ledger: activeLedger, convs, bots: activeBots, emit: (event) => hub.publish(event) });
        mountSettings(a, { dataDir, ledger: activeLedger, live, env, ...(runSecurity && { runSecurity }), mcp: activeMcp, channels: activeChannels, desktop, emit: (event) => hub.publish(event),
          ...(options.browserWindow && { browserWindow: options.browserWindow }), ...(options.chrome && { chrome: options.chrome }), ...(options.profiles && { profiles: options.profiles }),
          ...(options.front && { front: options.front }), ...(options.mcpRegistry && { mcpRegistry: options.mcpRegistry }), ...(phones && { phones }),
          apiModels: () => activeYuan.apiModels(),
          quota, ...(!fake && { balance: () => deepseekBalance(activeYuan) }) });
        stopKeepAwake = startKeepAwake({ ledger: activeLedger, desktop }); } });
    const backup = (reason: 'daily' | 'after_forget') => backupInCore({ dataDir, timezone: config.timezone, reason, ledger: activeLedger, emit: (event) => hub.publish(event) });
    const memoryApp = createMemoryApp({ dataDir, config, ledger, writer, yuan, port: () => bound, afterForget: () => { backup('after_forget'); hub.publish({ type: 'forgets.changed', data: {} }); } });
    const port = await new Promise<number>((resolve, reject) => {
      // 默认会把全局的 Response 换成它自己的，MCP SDK 靠 instanceof Response 读登录报错，换了就读成 [object Response]。
      server = serve({ overrideGlobalObjects: false, fetch: (req, ...args) => isMemoryPath(new URL(req.url).pathname) ? memoryApp.fetch(req, ...args) : app.fetch(req, ...args), hostname: config.http.bind, port: options.port ?? config.http.port }, (info) => { bound = info.port; resolve(info.port); });
      server.once('error', reject);
      options.chrome?.lines.mount(server);
    });
    if (!yuan.chain.ready().length) output('还没配置模型，消息已记录后可重放');
    else if (!await yuan.keyPresent()) output('模型 key 缺失，消息已记录后可重放');
    output(`元监听 http://${BOARD_HOST}:${port}（绑定 ${config.http.bind}）`);
    // 手机连不上不耽误别的：记一行，元照常起。
    void phones?.start().catch((error: unknown) => logMemory(dataDir, config.timezone, { type: 'phone', text: error instanceof Error ? error.message : String(error) }));
    // 看板这时已经能打开；下面要用外部工具的（接着上次没做完的、派活、预热）等它们连完。
    const recovered = mcp.ready.then(() => {
      hub.publish({ type: 'settings.changed', data: { key: 'mcp' } });
      return activeYuan.recoverInterrupted();
    });
    const activeDispatcher = dispatcher;
    wireTyping(yuan, { ledger, manager: activeChannels, log });
    const gateway = createGateway({ ledger, writer, yuan, permits, emit: (event) => hub.publish(event), manager: activeChannels,
      dispatch: (input) => dispatchMessage(commandDeps, input), transcribe: transcriber(dataDir),
      onDecided: (ticketId) => { activeRunner.update(ticketId); emitInbox(activeLedger, (event) => hub.publish(event)); activeDispatcher.kick(); } });
    // 渠道和看板一起能用，扫码、填密钥不等外部工具。来话等上次被打断的收拾完再落盘：恢复到一半插进来，会和被打断的那句并成同一轮，回复发不出去。
    // 多让一拍：和下面那次 kick 挤在同一串微任务里，会撞上它正在收尾的空趟，没人再叫醒这句话。
    activeChannels.start(async (msg) => { await recovered; await nextTurn(); await gateway(msg); });
    await recovered;
    activeBots.greetSilent();
    yuan.kick(); dispatcher.kick();
    // 预热失败只记一行：这家照常排着，第一轮再起进程。
    void yuan.warm().catch((error: unknown) => logMemory(dataDir, config.timezone, { type: 'brain_warm_failed', text: error instanceof Error ? error.message : String(error) }));
    // 回复、汇报、要你批都在账本事务里进 outbox，元那头入完不叫醒发送：看到这几类广播就踢一下。
    hub.subscribe((event) => { if (event.type === 'chat.done' || event.type === 'inbox.added') activeDispatcher.kick(); });
    yuan.onTurnEnd(() => activeDispatcher.kick());
    // 每月上限：调高了，因为到顶留着的消息马上接着答；花到八成、到顶各记一行，每轮说完看一眼；后台调用和工人花的不经过轮尾，靠每分钟这一拍。
    const monthNote = () => noteMonth(activeLedger, config, (event) => hub.publish(event));
    yuan.onTurnEnd(monthNote);
    hub.subscribe((event) => { if (event.type === 'settings.changed' && event.data.key === 'budget') { monthNote(); activeYuan.retryWaiting(); activeYuan.kick(); } });
    timers.start('month_note', { everyMs: 60_000, unref: true, now: true, run: monthNote });
    const panel = new TaskPanel(activeLedger,() => [],config.timezone); let panelRev = panel.rev();
    // 三步互不相干：一步出错，后面两步照做。
    timers.start('report', { everyMs: 1000, run: () => {
      timers.attempt('task_panel_drop', () => {
        const changes = panel.commitDue();
        // 收起的票被重新打开时账本里改了，没有请求替它推。
        if (panel.rev() !== panelRev) { panelRev = panel.rev(); hub.publish({ type: 'task-panel.updated', data: panel.snapshot() }); }
        if (changes.length) {
          for (const item of changes) if (item.kind === 'task') activeRunner.update(item.id);
          emitInbox(activeLedger,e => hub.publish(e)); activeDispatcher.kick();
        }
      });
      yuan?.report(Date.now());
      timers.attempt('intro_settle', () => activeIntro.settle());
    } });
    // 每天第一次闲置时备份（D42/D64 事件触发）：今天还没有快照、最后一条原话早于闲置阈值才做。
    // 失败后一小时内不重试，避免磁盘满时每分钟刷一次。
    let backupRetryAt = 0;
    timers.start('daily_backup', { everyMs: options.backupIntervalMs ?? 60_000, unref: true, run: () => {
      const now = new Date();
      if (now.getTime() < backupRetryAt || backedUpToday(dataDir, config.timezone, now)) return;
      const last = readArchiveLines(dataDir, config.agent.device_id).at(-1)?.occurred_at;
      if (last && now.getTime() - Date.parse(last) < config.memory.consolidate_idle_min * 60_000) return;
      if (!backup('daily')) backupRetryAt = now.getTime() + 3_600_000;
    } });
    timers.start('episode_sweep', { everyMs: 3_600_000, unref: true,
      run: () => { scanEdits(activeLedger); sweepEpisodes(activeLedger, new Date()); emitInbox(activeLedger, (event) => hub.publish(event)); } });
    // 活一收下就看能不能存成技能。夜里那趟还会补：这里没跑成的、七天没动静自己收掉的。
    timers.start('skill_draft', { everyMs: options.draftIntervalMs ?? 300_000, unref: true, run: async () => {
      sweepEpisodes(activeLedger, new Date()); await draftSkills({ dataDir, config, ledger: activeLedger, writer: activeWriter, env, runSecurity, now: () => new Date(), signal: stopDrafting.signal, botsChanged });
    } });
    // 本地日期一变就汇总昨天、清过期调用；启动后第一拍也补一次昨天（重跑覆盖）。
    const now = options.now ?? (() => new Date());
    let rolledFor: string | null = null;
    timers.start('metrics_daily', { everyMs: options.dailyIntervalMs ?? 60_000, unref: true, now: true, run: () => {
      const at = now(); const today = zonedTimestamp(at, config.timezone).slice(0, 10);
      if (today === rolledFor) return;
      rollupDay(activeLedger, new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10), config.timezone);
      pruneCalls(activeLedger, at);
      rolledFor = today;
    } });
    timers.start('retention', { everyMs: options.dailyIntervalMs ?? 60_000, unref: true,
      run: dailyRetention({ ledger: activeLedger, dataDir, timezone: config.timezone, now, log: (entry) => logMemory(dataDir, config.timezone, entry) }) });
    // 推荐：聊完歇下来再想，元自己判该不该想。
    timers.start('suggest', { everyMs: 60_000, unref: true, run: () => yuan?.suggestSoon() });
    // 额度用完停下的单到点自动续做：单独一拍，不靠后台一拍（0–8 点不跑）；启动时先补一次，core 停着时过了点的也续上。
    timers.start('quota_resume', { everyMs: 60_000, unref: true, now: true, run: () => activeRunner.resumeQuota(now()) });
    return { port, close };
  } catch (error) {
    await close().catch(() => { ledger?.close(); release(); });
    throw error;
  }
}
