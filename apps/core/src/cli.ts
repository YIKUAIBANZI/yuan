import { readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { ensureDataDir, initDataDir } from './init.ts';
import { resolveDataDir } from './paths.ts';
import { localStatus } from './status.ts';
import { stopCore } from './stop.ts';
import { restartCore } from './restart.ts';
import { CORE_ENTRY } from './platform/entry.ts';
import { platform } from './platform/index.ts';
import { LAUNCHD_LABEL, plistEnv, renderPlist, stableNode, validLabel } from './platform/mac/launchd.ts';
import type { Ledger } from './ledger/db.ts';
import type { ModelTier } from './memory/llm.ts';

// 要赶在任何人读 PATH、HOME 之前。
platform.prepareEnv(process.env);
const onMac = platform.info.os === 'mac';
const usage = `元 YUAN\n用法：yuan [--data-dir <路径>] <init|doctor|start|stop|restart|status|open|chat|consolidate|backup|restore|rollback|report|secret set|channels login${onMac ? '|launchd plist' : ''}> [--help]\n  init        初始化数据目录，只补缺失项\n  start       前台运行 core\n  stop        停止正在运行的 core，等它退出并释放运行锁\n  restart     重启 core；开了开机自启就${onMac ? '交给 launchd 拉起' : '在后台起'}，没开就在这个终端里前台重新启动${onMac ? '（--label 可改标签）' : ''}\n  status      只读检查运行锁、心跳和数据库是否可写\n  open        在默认浏览器里打开看板（core 要在跑）${onMac ? '' : '；加 --app 开成独立窗口，没在跑就先在后台起'}\n  chat [一句话]  在终端里和元对话（core 要在跑），终端里直接敲 yuan 也一样；stdin 是管道时逐行发，读完等收工，有卡没处理退出码 3\n  doctor      只读检查依赖、配置与登录状态\n  consolidate 整理一次长期记忆（--variant purpose|verify，--model router|consolidate|fallback）\n  backup      立刻做一份备份（账本、记忆、原话、配置），保留最近 7 份；元在跑时也能做\n  restore <备份> --to <空目录>  把一份备份恢复到空目录，核对通过才落地，不覆盖已有数据\n  rollback <对象>@<版本>  把技能或提示词撤回到旧版本（要先 start），比如 skill:x@2\n  report --week  过去 7 天的指标（要先 start）\n  secret set <名字>  把渠道密钥存进${platform.info.vault}（telegram-bot-token、feishu-app-id、feishu-app-secret、brave-key、tavily-key）\n  channels login <whatsapp|weixin>  请正在跑的 core 换码，终端里画二维码，扫上为止\n${onMac ? '  launchd plist 输出开机自启配置到标准输出（--label 可改标签），不安装\n' : ''}  --data-dir  数据目录（优先于 YUAN_DATA_DIR，默认 ~/yuan-data）\n  --help      显示帮助\n`;

async function main(): Promise<number> {
  let parsed: { values: { 'data-dir'?: string; help?: boolean; variant?: string; model?: string; label?: string; to?: string; week?: boolean; app?: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({
      options: { 'data-dir': { type: 'string' }, help: { type: 'boolean' }, variant: { type: 'string' }, model: { type: 'string' }, label: { type: 'string' }, to: { type: 'string' }, week: { type: 'boolean' }, app: { type: 'boolean' } },
      allowPositionals: true, strict: true,
    });
  } catch {
    process.stderr.write(`参数无效。\n${usage}`);
    return 2;
  }
  // 在终端里光敲 yuan 就是来说话的；脚本里漏写子命令照旧报错。
  const command = parsed.positionals[0] ?? (process.stdin.isTTY && process.stdout.isTTY && !parsed.values.help ? 'chat' : undefined);
  const launchdPlist = onMac && command === 'launchd' && parsed.positionals.length === 2 && parsed.positionals[1] === 'plist';
  const restoreArgs = command === 'restore' && parsed.positionals.length === 2;
  const rollbackArgs = command === 'rollback' && parsed.positionals.length === 2;
  const chatArgs = command === 'chat' && parsed.positionals.length === 2;
  const twoLevel = (command === 'secret' && parsed.positionals[1] === 'set' || command === 'channels' && parsed.positionals[1] === 'login') && parsed.positionals.length === 3;
  if ((parsed.positionals.length > 1 && !launchdPlist && !restoreArgs && !rollbackArgs && !chatArgs && !twoLevel) || ((command === 'secret' || command === 'channels') && !twoLevel) || (command === 'restore' && (!restoreArgs || !parsed.values.to)) || (command === 'launchd' && !launchdPlist) || (command === 'rollback' && !rollbackArgs) || (command === 'report') !== (parsed.values.week === true) || (parsed.values.app && command !== 'open') || (command !== undefined && !['init', 'doctor', 'start', 'stop', 'restart', 'open', 'chat', 'consolidate', 'status', 'launchd', 'backup', 'restore', 'rollback', 'report', 'secret', 'channels'].includes(command))
    || (!command && !parsed.values.help)) {
    process.stderr.write(`请指定有效子命令。\n${usage}`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if ((parsed.values.variant !== undefined && !['purpose', 'verify'].includes(parsed.values.variant)) || (parsed.values.model !== undefined && !['router', 'consolidate', 'fallback'].includes(parsed.values.model)) || (command !== 'consolidate' && (parsed.values.variant !== undefined || parsed.values.model !== undefined))) {
    process.stderr.write(`整理参数无效。\n${usage}`); return 2;
  }
  if (parsed.values.label !== undefined && ((!launchdPlist && command !== 'restart') || !validLabel(parsed.values.label))) {
    process.stderr.write(`--label 只能用于 launchd plist 和 restart，且只能含字母、数字、点和短横线。\n${usage}`); return 2;
  }
  if (parsed.values.to !== undefined && (command !== 'restore' || parsed.values.to === '')) {
    process.stderr.write(`--to 只能用于 restore，且不能为空。\n${usage}`); return 2;
  }
  if (parsed.values['data-dir'] === '') {
    process.stderr.write(`--data-dir 不能为空。\n${usage}`);
    return 2;
  }
  const home = process.env.HOME ?? homedir();
  const dataDir = resolveDataDir({ flag: parsed.values['data-dir'], env: process.env, home });
  // 重模块（start、渠道 SDK、记忆整理……）只在用到的那条命令里加载：--help、status、chat 不用等它们。
  try {
    if (command === 'secret') return await (await import('./cli/channels.ts')).runSecretSet(parsed.positionals[2] ?? '');
    if (command === 'channels') return await (await import('./cli/channels.ts')).runChannelsLogin(parsed.positionals[2] ?? '', { dataDir });
    if (command === 'rollback') return await (await import('./cli/channels.ts')).runRollback(parsed.positionals[1] ?? '', { dataDir });
    if (command === 'report') return await (await import('./cli/channels.ts')).runReport({ dataDir });
    if (command === 'open') return await (await import('./cli/channels.ts'))[parsed.values.app ? 'runOpenApp' : 'runOpen']({ dataDir });
    if (command === 'chat') return await (await import('./chat/run.ts')).chatCommand(dataDir, parsed.positionals[1]);
    if (command === 'stop') {
      const result = await stopCore(dataDir); process.stdout.write(`${result.text}\n`); return result.exitCode;
    }
    let foreground = false;
    if (command === 'restart') {
      const result = await restartCore({ dataDir, home, label: parsed.values.label ?? LAUNCHD_LABEL, run: (await import('./doctor.ts')).runCommand, env: process.env });
      process.stdout.write(`${result.text}\n`);
      if (result.kind === 'done') return result.exitCode;
      foreground = true;
    }
    if (launchdPlist) {
      const { env, skipped } = plistEnv(process.env, home);
      process.stdout.write(renderPlist({ label: parsed.values.label ?? LAUNCHD_LABEL, node: stableNode(process.execPath, env.PATH ?? ''), entry: CORE_ENTRY, dataDir, env }));
      if (skipped.length) process.stderr.write(`没有写入的环境变量（含账号密码或 ~）：${skipped.join('、')}\n`);
      return 0;
    }
    if (command === 'backup') {
      // 只读快照：不拿 core 锁、不跑迁移、不写账本；core 在不在跑都能做（m5-backup 并发测试）。
      const config = loadConfig(join(dataDir, 'config/yuan.yaml'));
      const { BackupError, createBackup } = await import('./ops/backup.ts');
      try {
        const result = createBackup({ dataDir, timezone: config.timezone, reason: 'manual' });
        const m = result.manifest;
        process.stdout.write(`✓ 备份好了：${result.dir}\n  账本 ${Object.values(m.tables).reduce((a, b) => a + b, 0)} 行（${Object.keys(m.tables).length} 张表），记忆 ${m.memory ? `${m.memory.commits} 次提交` : '还没有提交'}，文件 ${m.files.length} 个${result.pruned.length ? `；按保留 7 份删掉了最早的 ${result.pruned.join('、')}` : ''}\n`);
        return 0;
      } catch (error) {
        const text = error instanceof Error ? error.message : '备份没做成';
        (await import('./log.ts')).logMemory(dataDir, config.timezone, { type: 'backup_failed', reason: 'manual', code: error instanceof BackupError ? error.code : 'failed', text });
        process.stderr.write(`✗ ${text}。已有的备份没有动。\n`); return 1;
      }
    }
    if (command === 'restore') {
      const name = parsed.positionals[1] ?? '';
      const source = basename(name) !== name ? resolve(name) : join(dataDir, 'backups', name);
      const { restoreBackup } = await import('./ops/restore.ts');
      const result = restoreBackup(source, resolve(parsed.values.to ?? ''));
      process.stdout.write(`✓ 已恢复到 ${result.target}（核对过每个文件、账本行数和记忆提交数）\n用 yuan --data-dir ${result.target} start 在这份数据上启动。\n`);
      return 0;
    }
    if (command === 'status') {
      const result = localStatus(dataDir); process.stdout.write(`${result.text}\n`); return result.exitCode;
    }
    if (command === 'init') {
      const results = initDataDir(dataDir);
      for (const result of results) console.log(`✓ ${result.status === 'created' ? '新建' : '已存在'}：${result.path}`);
      const created = results.filter((r) => r.status === 'created').length;
      console.log(`汇总：新建 ${created} 项，已存在 ${results.length - created} 项。`);
      return 0;
    }
    if (command === 'consolidate') {
      const config = loadConfig(join(dataDir, 'config/yuan.yaml'));
      const [{ takeLock }, { Ledger }, { MemoryWriter }, { consolidate, syncPromptReleases }, { recordRedactions }] = await Promise.all([
        import('./start.ts'), import('./ledger/db.ts'), import('./memory/writer.ts'), import('./memory/consolidate.ts'), import('./ledger/redactions.ts')]);
      const release = takeLock(dataDir); let ledger: Ledger | undefined;
      try {
        ledger = new Ledger(dataDir); const activeLedger = ledger;
        syncPromptReleases(ledger);
        const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone,
          onRedact: (id, source, hits) => recordRedactions(activeLedger, id, source, hits) });
        const result = await consolidate({ dataDir, config, ledger, writer, variant: (parsed.values.variant ?? 'purpose') as 'purpose' | 'verify', model: parsed.values.model as ModelTier | undefined, env: process.env });
        process.stdout.write(`${JSON.stringify(result)}\n`); return result.status === 'failed' ? 1 : 0;
      } finally { ledger?.close(); release(); }
    }
    if (command === 'start' || foreground) {
      platform.proc.warm();
      ensureDataDir(dataDir);
      const [{ createCore }, { browserBuiltin, browserWindow, profileOf }, { computerBuiltin }, { chromeBuiltin, profileBuiltin }, { ChromeDesk }, { Profiles }, { profileScanner }, { logMemory }, { sitesOf }, { appList }] = await Promise.all([
        import('./start.ts'), import('./agent/mcp-browser.ts'), import('./agent/mcp-computer.ts'), import('./agent/mcp-chrome.ts'), import('./chrome/desk.ts'), import('./chrome/profiles.ts'), import('./settings/browser-profiles.ts'), import('./log.ts'), import('./settings/browser.ts'), import('./settings/computer.ts')]);
      // createCore 一开头就拿运行锁：装配途中来的第一次停止先记下，装配完立刻走正常停止，免得进程被默认处理直接杀掉、锁留在那。
      // 装配可能等很久（MCP、首次编译），再按一次就不等了：锁里是自己才删，删不掉也照退，下次启动会按 pid 已死当陈锁收掉。
      let core: Awaited<ReturnType<typeof createCore>> | undefined = undefined;
      let stopping = false;
      const unlisten = platform.service.onStopRequest(dataDir, () => { shutdown('SIGTERM'); });
      const off = () => { process.off('SIGINT', shutdown); process.off('SIGTERM', shutdown); unlisten(); };
      function shutdown(signal: NodeJS.Signals) {
        if (!core && !stopping) { stopping = true; return; }
        if (!core) {
          const lock = join(dataDir, 'run/core.lock');
          try { if (readFileSync(lock, 'utf8').trim() === String(process.pid)) unlinkSync(lock); } catch { /* 照退 */ }
          process.exit(signal === 'SIGINT' ? 130 : 143);
        }
        // 晚一拍再卸：依赖里的 signal-exit 排在后面，这时看不到别的处理就会当场杀掉进程，锁和账本都来不及收。
        setImmediate(off);
        void core.close().catch(() => { process.stderr.write('core 退出失败\n'); process.exitCode = 1; });
      }
      process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
      // 装配失败时 createCore 自己放锁再抛；这里卸掉信号处理，免得残留句柄让 Ctrl-C 失灵。
      const login = browserWindow(profileOf(dataDir));
      const chrome = new ChromeDesk();
      const desktop = platform.desktop({ dataDir, env: process.env });
      const { front } = desktop.open;
      const { timezone } = loadConfig(join(dataDir, 'config/yuan.yaml'));
      const profiles = new Profiles(chrome.lines, profileScanner((entry) => logMemory(dataDir, timezone, entry), desktop.chrome));
      core = await createCore({ dataDir, env: process.env, browserWindow: login, chrome, profiles,
        ...(front && { front: () => { front().catch((error: unknown) => { process.stderr.write(`元.app 没叫到前台：${(error as Error).message}\n`); }); } }),
        mcpBuiltins: (ledger) => [browserBuiltin(dataDir, () => sitesOf(ledger), login, () => profiles.name), ...(platform.info.can.computer ? [computerBuiltin(dataDir, appList(ledger), () => sitesOf(ledger))] : []), chromeBuiltin(dataDir, () => sitesOf(ledger), chrome), profileBuiltin(dataDir, () => sitesOf(ledger), profiles)] })
        .catch((error: unknown) => { off(); throw error; });
      if (stopping) shutdown('SIGTERM');
      return 0;
    }
    const { doctor, runCommand } = await import('./doctor.ts');
    const report = doctor({ nodeVersion: process.versions.node, env: process.env, runCommand, dataDir });
    const marks = { ok: '✓', warn: '!', fail: '✗' };
    for (const result of report.results) {
      console.log(`${marks[result.level]} ${result.name}：${result.detail}${result.hint ? `；建议：${result.hint}` : ''}`);
    }
    const count = (level: 'ok' | 'warn' | 'fail') => report.results.filter((r) => r.level === level).length;
    console.log(`汇总：通过 ${count('ok')} 项，告警 ${count('warn')} 项，失败 ${count('fail')} 项。`);
    return report.exitCode;
  } catch (error) {
    process.stderr.write(`✗ ${error instanceof Error ? error.message : '操作失败'}\n汇总：操作失败。\n`);
    return 1;
  }
}

process.exitCode = await main();
