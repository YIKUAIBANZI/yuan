import type * as Pi from '@earendil-works/pi-coding-agent';

// pi 的包入口连它的整个终端界面一起加载，头一次跑命令会把 core 卡住几百毫秒。
// 这里绕过入口，只取工具自己那一个文件；升级 pi 挪了位置，hands-bash、hands-files 的测试会红。
const load = <K extends 'createBashTool' | 'createReadTool' | 'createWriteTool'>(file: string) =>
  import(new URL(`core/tools/${file}.js`, import.meta.resolve('@earendil-works/pi-coding-agent')).href) as Promise<Pick<typeof Pi, K>>;

export const createBash = async (...args: Parameters<typeof Pi.createBashTool>) => (await load<'createBashTool'>('bash')).createBashTool(...args);
export const createRead = async (...args: Parameters<typeof Pi.createReadTool>) => (await load<'createReadTool'>('read')).createReadTool(...args);
/** 按文件头认图，不看扩展名；不是能发给模型的图回 null。 */
export const imageMime = async (path: string) => ((await import(new URL('utils/mime.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href)) as { detectSupportedImageMimeTypeFromFile(p: string): Promise<string | null> }).detectSupportedImageMimeTypeFromFile(path);
export const createWrite = async (...args: Parameters<typeof Pi.createWriteTool>) => (await load<'createWriteTool'>('write')).createWriteTool(...args);
