const PREFIX = 'YUAN_QUESTION:';
export function parseWorkerQuestion(message: string): string | null {
  const line = message.trimEnd().split(/\r?\n/u).at(-1) ?? '';
  if (!line.startsWith(PREFIX)) return null;
  return [...line.slice(PREFIX.length).trim()].slice(0, 2000).join('') || null;
}
/** 压成一行、截短、不留句尾标点。「；」换掉：看板靠它拆汇报。 */
export function brief(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').replaceAll('；', '，').trim().replace(/[。.，,\s]+$/u, '');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/** 说给主人和写进任务行的提问，留多长。 */
export const QUESTION_MAX = 200;
// 只检测问题候选，不能把自然语言变成授权；代码块之外的整条最终消息都检查。
export function looksLikeUnmarkedQuestion(message: string): boolean {
  if (parseWorkerQuestion(message)) return false;
  let fenceLength = 0;
  const lines = message.split(/\r?\n/u).map(text => {
    const fence = /^\s*(`{3,})(.*)$/u.exec(text);
    const inCode = fenceLength > 0 || !!fence;
    if (fence) {
      const [, ticks = '', suffix = ''] = fence;
      if (!fenceLength) fenceLength = ticks.length;
      else if (ticks.length >= fenceLength && !suffix.trim()) fenceLength = 0;
    }
    return { text: text.trim(), inCode };
  }).filter(line => line.text);
  return lines.some(({ text, inCode }) => !inCode && /[？?]$/u.test(text.replace(/^[\s*_`]+|[\s*_`）)]+$/gu, '')));
}
// ACP的文本按chunk到达。保留普通消息的尾窗，同时独立保留末行的前2000字，
// 防止超长提问把前缀挤出尾窗；工具调用会清空当前消息，不能认中间消息。
export class FinalWorkerMessage {
  private tail = '';
  private raw = '';
  private truncated = false;
  private lineEnd = '';
  private questionFence = 0;
  private sawQuestion = false;
  private line = '';
  private lineLength = 0;
  private lineHasText = false;
  private lastNonempty = '';
  reset(): void { this.tail = ''; this.raw = ''; this.truncated = false; this.lineEnd = ''; this.questionFence = 0; this.sawQuestion = false; this.line = ''; this.lineLength = 0; this.lineHasText = false; this.lastNonempty = ''; }
  private questionOnLine(): boolean {
    return !this.questionFence && !/^\s*`{3,}/u.test(this.line) && /[？?]/u.test(this.lineEnd);
  }
  rawText(): string { return this.raw + (this.truncated ? '\n[工人最终消息已截断]' : ''); }
  hasUnmarkedQuestion(): boolean { return !parseWorkerQuestion(this.text()) && (this.sawQuestion || this.questionOnLine()); }
  append(text: string): void {
    this.tail = (this.tail + text).slice(-16000);
    this.truncated ||= this.raw.length + text.length > 16000;
    this.raw = (this.raw + text).slice(0,16000);
    for (const char of text) {
      if (char === '\n') {
        this.sawQuestion ||= this.questionOnLine();
        // 行尾的 \r 不算这一行的字，和整段判时按 \r?\n 切行一致。
        const fence = /^\s*(`{3,})(.*)$/u.exec(this.line.replace(/\r$/u, ''));
        if (fence) {
          const ticks = (fence[1] ?? '').length;
          if (!this.questionFence) this.questionFence = ticks;
          else if (ticks >= this.questionFence && !fence[2]?.trim()) this.questionFence = 0;
        }
        this.lineEnd = '';
        if (this.lineHasText) this.lastNonempty = this.line;
        this.line = ''; this.lineLength = 0; this.lineHasText = false;
      } else {
        // 只记这一行最后一个有意义的字：后面跟多长的空白、括号都不影响判它是不是问号。
        if (!/[\s*_`）)]/u.test(char)) this.lineEnd = char;
        if (/\S/u.test(char)) this.lineHasText = true;
        // parseWorkerQuestion本来就去掉问题首部空白；不让任意长空白占掉问题额度。
        if (this.line === PREFIX && /\s/u.test(char)) continue;
        if (this.lineLength < PREFIX.length + 2000) { this.line += char; this.lineLength++; }
      }
    }
  }
  text(): string {
    const question = parseWorkerQuestion(this.lineHasText ? this.line : this.lastNonempty);
    const tailQuestion = parseWorkerQuestion(this.tail);
    if (question) return tailQuestion === question ? this.tail : `${PREFIX} ${question}`;
    // 尾窗恰好从行中的标记开始时，省略号保持“被截断”事实，不能伪造行首。
    return tailQuestion ? `…${this.tail}` : this.tail;
  }
}
