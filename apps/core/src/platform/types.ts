// 和操作系统打交道的事都从这个口子走：mac/ 和 windows/ 各实现一份，别处不判断系统、不写死系统命令和目录。
import type { ChildProcessByStdio, SpawnOptions, SpawnSyncReturns } from 'node:child_process';
import type { Stats } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import type { MachineInfo } from '@yuan/shared';

export type CheckResult = { name: string; level: 'ok' | 'warn' | 'fail'; detail: string; hint?: string };
export type CommandResult = { status: number | null; stdout: string; stderr?: string; timedOut?: boolean };
export type RunCommand = (command: string, args: string[], env: NodeJS.ProcessEnv) => CommandResult;

type Input = 'pipe' | 'ignore';
export type Child<In extends Input = 'pipe'> = ChildProcessByStdio<In extends 'pipe' ? Writable : null, Readable, Readable>;
export type LaunchOptions<In extends Input = 'pipe'> = Omit<SpawnOptions, 'detached' | 'windowsHide' | 'stdio'> & { stdio: [In, 'pipe', 'pipe'] };

/** 起进程、认进程、杀一整棵。group 是 startGroup 起的那个进程的编号，它的后代都算在里面。 */
export type ProcessPort = {
  /** core 起来时调一次，把起组要用的东西先备好；不调也能用，只是头一次慢。 */
  warm(): void;
  /** 起一组进程：以后能连后代一起停掉。Windows 上命令可以是 npm 装的 .cmd。 */
  startGroup<In extends Input>(command: string, args: string[], options: LaunchOptions<In>): Child<In>;
  /** 起一个就完的小命令，不成组。 */
  run<In extends Input>(command: string, args: string[], options: LaunchOptions<In>): Child<In>;
  /** 别的库替我们起进程时，把命令先换成它能直接起的；找不到这个命令就抛 ENOENT。 */
  direct(command: string, args: string[], env: NodeJS.ProcessEnv): { command: string; args: string[] };
  runSync(command: string, args: string[], options: Omit<SpawnOptions, 'detached' | 'windowsHide' | 'stdio'> & { timeout?: number; input?: string }): SpawnSyncReturns<string>;
  exists(group: number): boolean;
  /** 先请它退，过了 graceMs 强杀；确认整组没了才返回，确认不了就抛。 */
  terminate(group: number, graceMs?: number): Promise<void>;
  terminateSync(group: number): void;
  /** 立刻强杀整组，不等、不抛；组已经没了也行。 */
  kill(group: number): void;
  /** 命令超时：先杀在干活的，管道下游的 tail 之类留给它把攒着的输出吐完。 */
  killWorking(group: number): void;
  /** 这个进程的命令行；没有这个进程回 ''，查不了回 null。 */
  commandOf(pid: number): string | null;
  /** 这个进程哪一刻起的，只拿来比是不是同一个；没有这个进程回 ''，查不了抛。 */
  startedAt(pid: number): string;
  /** 谁占着这个本机端口：编号和程序名；没人占是空的，查不了回 null。 */
  portHolders(port: number): { pid: number; name: string }[] | null;
};

export type ShellPort = {
  /** 跑 `-c` 命令的 shell，非登录。Windows 上是 Git for Windows 带的；没装就抛一句主人看得懂的。 */
  bash(): string;
  sh(): string;
  /** 给 bash、sh 用的环境：Windows 上让 Git 带的 find、sort、tar 排在系统同名命令前面。 */
  env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** 命令工具的说明里补一句：在这个系统上写命令要知道的。 */
  bashNote: string;
  /** 派活时给工人补一句这个系统上要知道的；没有是 ''。 */
  workerNote: string;
  /** 这个系统上 Python 3 的命令名。 */
  python: string;
  /** 主人填的一行命令里，反斜杠后面跟着 next 时是不是转义；quoted 是在双引号里。Windows 上它多半是路径的分隔符。 */
  escapes(next: string, quoted: boolean): boolean;
  /** PATH 上找一个能跑的文件，回绝对路径；Windows 上认 PATHEXT，.cmd 垫片会解到它真正指的程序。 */
  find(command: string, dirs: string[]): string | undefined;
  /** PATH 之外再看的用户安装目录。 */
  extraDirs(home: string): string[];
  /** 没装命令行、只装了桌面应用的 agent，命令行在应用自己的目录里；没有是 undefined。 */
  inApp(command: string): string | undefined;
  /** 工人的 PATH 里要换掉的。 */
  workerPath(path: string): string;
  /** 子进程除了共用白名单以外还离不开的系统变量名，没有密钥。 */
  envKeys: readonly string[];
  /** 在 dir 里给每个名字装一个垫片，跑起来都是 script（sh 写的，按 $0 认名字；里面的 floor_script 是它自己、floor_node 是 node）。回 bash 的 PATH 里怎么写这个目录。 */
  installShims(at: { dir: string; script: string; names: string[] }): string;
  /** 这个系统上读写密钥的命令，和 git push 一样要拦。 */
  vaultTools: readonly string[];
  /** 命令垫片能不能放进 Claude Code 自己的进程：Mac 上它要从 PATH 调 security 读自己的登录，不能。 */
  shimsClaude: boolean;
};

export type FilesPort = {
  /** 是当前用户自己的。 */
  mine(stat: Stats): boolean;
  /** 是当前用户自己的，权限位也恰好是 mode。Windows 上没有权限位，靠用户目录的 ACL，只看 mine。 */
  sealed(stat: Stats, mode: number): boolean;
  /** 是当前用户自己的，别的用户读不了也写不了。Windows 上同样只看 mine。 */
  privateTo(stat: Stats): boolean;
  /** 打开时不跟软链；没有这个标志的系统是 0。 */
  noFollow: number;
  /** 把写好的文件或目录项落盘。Windows 上目录没有这回事，跳过。 */
  sync(path: string): void;
  /** 每张票的临时目录建在哪：短、本机所有 core 共用。 */
  tmpRoot(): string;
  /** 让子进程把临时文件放进 dir 要设的变量。Windows 上只管得到认 TMPDIR 的。 */
  tmpEnv(dir: string): Record<string, string>;
  /** 文件或目录改名。Windows 上它（或目录里的文件）正被别的程序（杀毒、索引）开着就改不了，等它放手再试。 */
  rename(from: string, to: string): void;
  /** 系统的临时目录有哪几种写法：删这底下的东西可以不问。 */
  tmpDirs(): string[];
  /** 沙盒和手都不让读的系统目录。 */
  privateDirs(home: string): string[];
  /** 这张票的临时目录太长，Claude Code 会静默换到别处去。 */
  tmpTooLong(dir: string): boolean;
  /** 读配置时指给它就等于没有配置的那个文件。 */
  devNull: string;
  /** pnpm、corepack 默认把包放哪。 */
  packageDirs(home: string): { pnpm: string; corepack: string };
  /** 解一个 tar 或 zip 到目录里。 */
  unpack(archive: string, into: string): Promise<void>;
  /** 这个 zip（Office 文件也是）解不解得开。解不开回原因。 */
  zipProblem(path: string, signal: AbortSignal): Promise<string | null>;
};

/** 只给本机进程用的通道：Mac 是 unix socket 文件，Windows 是命名管道。两头都拿这个字符串去 listen / connect。 */
export type IpcPort = {
  path(dir: string, name: string): string;
  /** 清掉上次留下的；命名管道随进程消失，什么都不做。 */
  clear(path: string): void;
};

export type NetPort = {
  /** 系统自带的 ssh。 */
  ssh: string;
  /** 主人在系统设置里开着的 HTTPS 代理；没开是 null。 */
  systemProxy(): Promise<string | null>;
};

/** 系统里存密钥的地方：Mac 是钥匙串，Windows 是当前用户的 DPAPI 加密文件。密钥不进命令行参数、不进日志。 */
type VaultItems = {
  /** 没有这一条回 undefined；读不了记日志，也回 undefined。 */
  read(service: string, account: string, env: NodeJS.ProcessEnv): Promise<string | undefined>;
  /** 写完读回来比过才算存上，不然抛。 */
  write(service: string, account: string, value: string, env: NodeJS.ProcessEnv): Promise<void>;
  remove(service: string, account: string, env: NodeJS.ProcessEnv): Promise<void>;
};
export type VaultPort = VaultItems & {
  /** 任意长、任意字符的文本（连接器的令牌）；上面那组在 Mac 上只装得下一行短的。 */
  long: VaultItems;
  /** 在终端里问主人要这一条，不回显；回退出码。 */
  ask(service: string, account: string): Promise<number>;
};

/** 从外面让 core 好好停下、再拉起来。自启的开关在 DesktopPort.power。 */
export type ServicePort = {
  /** core 起来以后听着：每次有人请它停就调 onStop。靠信号的系统上什么都不做。回收掉它的函数。 */
  onStopRequest(dataDir: string, onStop: () => void): () => void;
  /** 请 pid 那个 core 停下；停没停由调用方确认，请不动就抛。 */
  requestStop(dataDir: string, pid: number): Promise<void>;
  /** 停好以后怎么再拉起来。text 是要印的那句；started 是交给系统起了，waiting 是还没起来时说的，log 是那时去看哪个文件；foreground 是得在当前终端里起。 */
  relaunch(at: { dataDir: string; home: string; label: string; env: NodeJS.ProcessEnv; run: RunCommand }):
    { kind: 'started'; text: string; waiting: string; log: string } | { kind: 'foreground' | 'failed'; text: string };
  /** 在后台起一个 core，不开终端窗口，崩了不重来；只有要靠图标起元的系统给。 */
  startHidden?(at: { dataDir: string; env: NodeJS.ProcessEnv }): { /** 已经退了就回日志最后几行，还没退是 null。 */ failed(): string | null; log: string };
  /** 把程序和参数拼成一行，主人粘贴进这个系统的终端就能跑。 */
  typed(words: string[], home: string): string;
};

/** yuan doctor 里跟系统走的几项。run 由 doctor 给，测试好注入。 */
export type DoctorPort = {
  /** 缺了这个工具怎么装。 */
  installHint(tool: 'git' | 'rg' | 'gitleaks' | 'git-filter-repo', bundled: boolean): string;
  autostart(at: { dataDir: string; home: string; run: RunCommand; env: NodeJS.ProcessEnv }): CheckResult;
  /** 存密钥的地方有没有这一条；unknown 是没查成。 */
  hasKey(service: string, account: string, at: { run: RunCommand; env: NodeJS.ProcessEnv }): 'yes' | 'no' | 'unknown';
  /** 端口占用查不了时，自己怎么看一眼。 */
  portHint(port: number): string;
  /** 只有这个系统要查的几项。 */
  extra(): CheckResult[];
};

export type FolderPort = {
  /** 弹系统的选文件夹面板；主人取消了回 null。 */
  pick(): Promise<string | null>;
  /** 按名字在本机找文件夹，回绝对路径。 */
  find(name: string): Promise<string[]>;
};
export type AwakeKind = 'busy' | 'plugged';
export type PowerPort = {
  /** 登录后自启装没装。 */
  autostart(): boolean;
  setAutostart(on: boolean): void;
  /** 撑着不让电脑睡：hold 开始撑，release 放手，held 看现在撑没撑着。
   *  busy 是元在干活时撑，电池上也撑；plugged 是插着电就一直撑，拔了电照常睡。两种各管各的。 */
  hold(kind: AwakeKind): void;
  release(kind: AwakeKind): void;
  held(kind: AwakeKind): boolean;
};
/** 本机某个浏览器里的一个 Profile：app 是应用名，dir 是它的目录名。 */
export type ProfileAt = { app: string; dir: string };
/** 装了的 Chromium 系浏览器；data 是它的用户数据目录（里面有 Local State），bundle 是 Mac 上取图标用的，别的系统没有。 */
export type InstalledBrowser = { id: string; label: string; app: string; data: string; bundle?: string };
export type ChromePort = {
  /** 本机装了哪些；每次现扫。home 只有测试给。 */
  installed(home?: string): InstalledBrowser[];
  /** 元自己开的那台浏览器用哪个：Playwright 的 channel。 */
  channel(): 'chrome' | 'msedge';
  /** 点了「安装」以后主人要做的那几步。 */
  installHint: string;
  /** 旧扩展要重新加载时说的。 */
  reloadHint: string;
  /** 打开扩展页，再在文件管理器里选中这个文件夹：装扩展只差主人拖一下。不给 at 就是主人的 Chrome；给了先在那个 Profile 里打开 url，扩展页才会开在它里面。 */
  install(dir: string, at?: ProfileAt & { url: string }): Promise<void>;
  /** 用这个 Profile 打开一个网址；不给网址就是在后台把浏览器开起来，不抢到最前。 */
  open(at: ProfileAt, url?: string): Promise<void>;
};
/** 用系统默认的方式打开。 */
export type OpenPort = {
  url(url: string): Promise<void>;
  /** 在文件管理器里打开这个文件夹。 */
  folder(path: string): Promise<void>;
  /** 在文件管理器里选中这个文件。 */
  reveal(path: string): Promise<void>;
  /** 把元的窗口叫到最前；没有这回事的系统不给。 */
  front?(): Promise<void>;
  /** 用浏览器开一扇没有地址栏的独立窗口；自己有壳的系统不给。 */
  window?(url: string): Promise<void>;
  /** 弹一个系统消息框：从图标起的，出错时没有终端可看。 */
  alert?(text: string): Promise<void>;
};
export type DesktopPort = { folders: FolderPort; power: PowerPort; chrome: ChromePort; open: OpenPort };

export type Platform = {
  info: MachineInfo;
  /** 给手机看的这台电脑的名字。 */
  computerName(): string;
  /** 进程一进来先补齐环境变量：Windows 没有 HOME、TMPDIR，PATH 的大小写也不一样。 */
  prepareEnv(env: NodeJS.ProcessEnv): void;
  proc: ProcessPort;
  shell: ShellPort;
  files: FilesPort;
  ipc: IpcPort;
  net: NetPort;
  vault: VaultPort;
  service: ServicePort;
  doctor: DoctorPort;
  desktop(at: { dataDir: string; env: NodeJS.ProcessEnv }): DesktopPort;
};
