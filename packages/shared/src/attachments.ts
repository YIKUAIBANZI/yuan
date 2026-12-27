/** 一条消息最多带几个文件、单个多大、合计多大；core 的接口和看板的输入框共用。 */
export const MAX_ATTACH_FILES = 10;
export const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACH_TOTAL_BYTES = 50 * 1024 * 1024;

/** 主人发来的一个文件：存在 workspace/inbox/，账本 inbound_files 记是哪条话带的。width、height 同 AgentFile。 */
export type InboundFile = { id: string; inbound_id: string; path: string; name: string; size: number; width?: number; height?: number; created_at: string };

/** POST /api/messages 里的一个文件；data 是 base64。 */
export type OutgoingFile = { name: string; data: string };

/** 元在话里看到的那一行；渠道来的文件早就是这个写法。 */
export const fileLine = (path: string): string => `[收到文件] ${path}`;

/** 主人指给元的一个本机文件夹：不上传，元拿着绝对路径自己去看。label 是给人看的（家目录写成 ~）。 */
export type FolderRef = { path: string; label: string };
/** GET /api/folders/recent：最近干过活的文件夹，新的在前。 */
export type RecentFoldersResponse = { folders: FolderRef[] };
const FOLDER_MARK = '[收到文件夹] ';
export const folderLine = (path: string): string => `${FOLDER_MARK}${path}`;
/** 话里那一行指的文件夹路径；不是这种行回 null。 */
export const folderOfLine = (line: string): string | null => line.startsWith(FOLDER_MARK) ? line.slice(FOLDER_MARK.length) : null;
