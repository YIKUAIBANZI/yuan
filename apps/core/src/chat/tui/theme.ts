// 终端界面的颜色、字符和状态词都在这里定一次，别处只引用。
import { colorToOklch, mixColors, parseColor, rgbColor, styleText, type Color, type EditorTheme, type MarkdownTheme, type TerminalColorMode, type TextAttributes } from '@earendil-works/pi-tui';

/** none：主人设了 NO_COLOR，只留粗体和反白。 */
export type ColorMode = TerminalColorMode | 'none';
type Rgb = { r: number; g: number; b: number };

// 每种色三个值：深底、浅底、还不知道底色时两边都看得清的那个。
const TONES = {
  brand: ['#8CC4FF', '#2B6FE3', '#4F97F7'],
  dim: ['#8E8B99', '#6F6B7A', '#85828F'],
  line: ['#4B4858', '#CBC7D7', '#85828F'],
  warm: ['#F2B56B', '#A95F0A', '#CC8528'],
  bad: ['#FF8F8F', '#C93A3A', '#E05A5A'],
  good: ['#7FD6A4', '#23855A', '#3FA877'],
} as const;
export type Tone = keyof typeof TONES;
/** 图标上的颜色：头像、大字、干活时那张小脸，不跟底色变。 */
export const ICON = { outline: '#332B57', /** 256 色里离描边最近的那格偏紫红，换成藏青。 */ outline256: '#00005F', face: '#9CCFFF', wordTop: '#93D0FF', wordBottom: '#3F7DF0' } as const;

export const GLYPH = {
  /** 天线上那颗球：实心是元在说话，空心是它做过的一步。 */
  said: '●', step: '○', prompt: '❯', done: '✓', failed: '✗', pending: '·', running: '◐', paused: '-', more: '…',
} as const;

export const WORDS = {
  think: '思考中', write: '撰写中', stopping: '正在停止', escStop: 'Esc 停止',
  inbox: '待处理', running: '进行中', tasks: '任务', noTasks: '没有任务', workers: '工人', sendTo: '派给', enter: '回车', switchTo: '切换过去', dispatch: '派活', answer: '回答', receipt: '收到', openHint: '回车 打开   Esc 关闭', backHint: 'Esc 返回', wrap: '收工', plan: '清单', connecting: '连接中',
} as const;

const colors = new Map<string, Color>();
const color = (hex: string): Color => {
  const known = colors.get(hex); if (known) return known;
  const made = parseColor(hex); colors.set(hex, made); return made;
};

export class Theme {
  readonly mode: ColorMode;
  private scheme: 0 | 1 | 2 = 2;
  private saidBg: Color = color('#3B3D54');
  constructor(mode: ColorMode) { this.mode = mode; }

  /** 终端报了自己的底色：换成对应的一套，主人那句的底色从它身上调出来。 */
  setBackground({ r, g, b }: Rgb): void {
    const background = rgbColor(r, g, b);
    const light = colorToOklch(background).l > 0.6;
    this.scheme = light ? 1 : 0;
    this.saidBg = mixColors(background, color(light ? '#3F5FD0' : '#A9B8FF'), light ? 0.09 : 0.17, 'srgb');
  }

  paint(text: string, o: TextAttributes & { fg?: string; bg?: string }): string {
    const { fg, bg, ...attributes } = o;
    if (this.mode === 'none') return styleText(text, attributes, '256color');
    return styleText(text, { ...attributes, ...(fg !== undefined && { fg: color(fg) }), ...(bg !== undefined && { bg: color(bg) }) }, this.mode);
  }
  tone(tone: Tone, text: string, attributes: TextAttributes = {}): string { return this.paint(text, { ...attributes, fg: TONES[tone][this.scheme] }); }
  bold(text: string): string { return this.paint(text, { bold: true }); }
  /** 主人那句的底；不知道终端底色时连字色一起定，免得深字压在深底上。 */
  owner(text: string): string {
    if (this.mode === 'none') return text;
    return styleText(text, { bg: this.saidBg, ...(this.scheme === 2 && { fg: color('#FFFFFF') }) }, this.mode);
  }

  get markdown(): MarkdownTheme {
    const tone = (t: Tone, a: TextAttributes = {}) => (text: string) => this.tone(t, text, a);
    const attr = (a: TextAttributes) => (text: string) => this.paint(text, a);
    return {
      heading: attr({ bold: true }), bold: attr({ bold: true }), italic: attr({ italic: true }), strikethrough: attr({ strikethrough: true }), underline: attr({ underline: true }),
      link: tone('brand', { underline: true }), linkUrl: tone('dim'), code: tone('brand'), codeBlock: text => text, codeBlockBorder: fence => this.tone('dim', fence === '```' ? '╰' : `╭ ${fence.slice(3)}`.trimEnd()),
      quote: tone('dim'), quoteBorder: tone('line'), hr: tone('line'), listBullet: tone('brand'),
    };
  }
  get editor(): EditorTheme {
    return {
      borderColor: text => this.tone('line', text),
      selectList: { selectedPrefix: text => this.tone('brand', text), selectedText: text => this.tone('brand', text, { bold: true }), description: text => this.tone('dim', text), scrollInfo: text => this.tone('dim', text), noMatch: text => this.tone('dim', text) },
    };
  }
}
