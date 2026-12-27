import { accessSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function localStatus(dataDir: string, now = Date.now()): { exitCode: number; text: string } {
  try {
    const pid = Number(readFileSync(join(dataDir, 'run/core.lock'), 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return { exitCode: 1, text: '运行锁内容无效，无法确认元的状态' };
    try { process.kill(pid, 0); } catch { return { exitCode: 1, text: '运行锁对应的进程不可确认，元可能没有在运行' }; }
    let beat: { at?: unknown; pid?: unknown; db_writable?: unknown };
    try { beat = JSON.parse(readFileSync(join(dataDir, 'run/heartbeat'), 'utf8')) as typeof beat; }
    catch { return { exitCode: 1, text: '心跳缺失或无法读取，无法确认元是否正常' }; }
    if (!beat || beat.pid !== pid || typeof beat.at !== 'string') return { exitCode: 1, text: '心跳与运行锁不一致，无法确认元是否正常' };
    const at = Date.parse(beat.at);
    if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) return { exitCode: 1, text: '心跳时间无效，无法确认元是否正常' };
    if (now - at > 120000) return { exitCode: 1, text: '心跳已超过两分钟，元可能卡住了' };
    // 心跳里带了 core 自己测的结果；再从这边查一次文件权限，两边任一说不可写都算失败。
    if (beat.db_writable === false) return { exitCode: 1, text: `元在运行（进程 ${pid}），但数据库不可写` };
    try { accessSync(dataDir, constants.W_OK); accessSync(join(dataDir, 'ledger.db'), constants.W_OK); }
    catch { return { exitCode: 1, text: `元在运行（进程 ${pid}），但数据库不可写` }; }
    return { exitCode: 0, text: `元在运行，心跳正常（进程 ${pid}）` };
  } catch { return { exitCode: 1, text: '运行锁缺失或无法读取，无法确认元是否在运行' }; }
}
