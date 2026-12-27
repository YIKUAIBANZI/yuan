import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// vitest 和 playwright 共用的 globalSetup：几百个测试各自 mkdtemp 不删，这里让整次运行落在一个专属目录里，结束整个删掉。
// 目录名带主进程 pid：被 kill -9 来不及删的，下次运行看 pid 已死就删；不按时间判断，别的会话可能正同时在跑。
export default function setup() {
  const base = tmpdir();
  for (const name of readdirSync(base)) {
    const pid = /^yuan-test-(\d+)$/.exec(name)?.[1];
    if (pid && !alive(Number(pid))) remove(join(base, name));
  }
  const root = join(base, `yuan-test-${process.pid}`);
  mkdirSync(root, { recursive: true });
  // 测试进程、core、Chromium 都从这次运行的主进程继承环境，os.tmpdir() 每次调用都现读 TMPDIR。
  process.env.TMPDIR = root;
  return () => remove(root);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 有的测试把目录 chmod 成不可读写，rmSync 删不进去；放开权限再删一次。
function remove(path: string) {
  try { rmSync(path, { recursive: true, force: true }); }
  catch { unlock(path); rmSync(path, { recursive: true, force: true }); }
}

function unlock(dir: string) {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
}
