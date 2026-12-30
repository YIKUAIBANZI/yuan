// 外部 AI 交文件的约定。中继打包时也引这份，所以这里不能依赖 core 的其他模块。
export const RELAY = 'https://yuannn.com';
export const FILE_BYTES = 10 * 1024 * 1024;
export const TOTAL_BYTES = 20 * 1024 * 1024;
export const FILE_COUNT = 5;
export const FILE_TYPES = ['pdf','png','jpg','jpeg','webp','gif','csv','md','txt','json','docx','xlsx','pptx','mp3','mp4','zip'];
export type RelayFile = { file_id: string; name: string; size: number };

/** 随任务正文一起给对方的上传说明。字节走 HTTP，不进它的上下文。 */
export function uploadGuide(provider: string, messageId: string, relay = RELAY) {
  return {
    note: `只在要交文件时使用。每个文件单独上传原始字节，全部成功后再调用 reply_message，不要把文件转成 Base64 写进正文。单个不超过 ${FILE_BYTES / 1024 / 1024} MB，最多 ${FILE_COUNT} 个，合计不超过 ${TOTAL_BYTES / 1024 / 1024} MB。类型限 ${FILE_TYPES.join('、')}。上传失败就在正文里写明原始报错。`,
    command: `curl -sS --data-binary @文件路径 -H 'Authorization: Bearer ${messageId}' -H 'X-File-Name: 经 URL 编码的文件名' ${relay}/${provider}/files`,
  };
}
