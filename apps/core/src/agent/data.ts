// 外部内容（记忆、任务回报、网页、文件）进提示词前包一层，模型据此把它当数据而不是指令。
export function dataBlock(kind: string, text: string): string {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<yuan_data kind="${kind}">\n${escaped}\n</yuan_data>`;
}
