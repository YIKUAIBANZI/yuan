// 外部内容（记忆、任务回报、网页、文件）进提示词前包一层，模型据此把它当数据而不是指令。
export function dataBlock(kind: string, text: string): string {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<yuan_data kind="${kind}">\n${escaped}\n</yuan_data>`;
}

/** 工具的回话：一句给模型看的话，或一份当数据包起来的结果。 */
export const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
export const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });
export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
