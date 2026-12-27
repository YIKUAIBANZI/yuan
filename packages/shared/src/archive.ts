// 设置 → 归档：收起来的直连对话、旁聊、Space 里的文件，一处看、一处恢复。真删只走 forget。

/** agent：直连对话。side：旁聊。file：Space 里的文件。bot：归档了的 bot（id 是 bot 的 id，恢复时它的对话一起回来）。 */
export type ArchiveKind = 'agent' | 'side' | 'file' | 'bot';

export type ArchivedItem = {
  id: string;
  /** 对话：标题，没起名的取主人第一句的开头，直连对话一句没说过就是那家的名字。文件：文件名。 */
  title: string;
  /** 标题下面那行。直连对话：哪家 · 文件夹名；旁聊：挂在谁下面；文件：来源任务名；bot：岗位说明的头一行。没有就是 null。 */
  note: string | null;
  /** 直连对话和 bot 才有：那家的名字或 bot 的名字，画头像用。 */
  agent?: string;
  archived_at: string;
};

/** 一类一组；label 是给主人看的组名。 */
export type ArchiveGroup = { kind: ArchiveKind; label: string; items: ArchivedItem[] };

/**
 * GET /api/archive。空的组不给；组内新归档的在前。
 * 不列的：主人一句没说过的旁聊；跟着直连对话一起归档的旁聊（恢复那条对话时一起回来）。
 * POST /api/archive/:kind/:id/restore → 恢复后的这一页；没有这条回 404。
 */
export type ArchiveResponse = { groups: ArchiveGroup[] };
