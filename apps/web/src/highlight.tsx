import type { ReactNode } from 'react';

// 只分四种颜色：注释、字符串、数字、关键字。不求认全语法，认不出的原样给。
const HASH = new Set(['sh', 'bash', 'zsh', 'shell', 'py', 'python', 'yaml', 'yml', 'toml', 'rb', 'ruby']);
const SLASH = new Set(['js', 'jsx', 'ts', 'tsx', 'json', 'css', 'swift', 'go', 'rust', 'rs', 'java', 'c', 'cpp', 'kotlin']);
const WORDS = 'as|async|await|break|case|class|const|continue|def|do|done|elif|else|enum|esac|export|extends|fi|finally|for|from|func|function|guard|if|import|in|interface|let|match|new|private|public|return|self|static|struct|switch|then|this|throw|try|type|var|while|with|yield|true|false|null|None|True|False|nil|undefined';
const STRING = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|` + '`(?:\\\\.|[^`\\\\])*`';
const rule = (comment: string) => new RegExp(`(${comment})|(${STRING})|(?<![\\w.#-])(\\d[\\d._]*)(?![\\w-])|(?<![\\w.$-])(${WORDS})(?![\\w-])`, 'gm');
const BY_HASH = rule(String.raw`(?<=^|\s)#.*$`);
const BY_SLASH = rule(String.raw`(?<=^|\s)//.*$|/\*[\s\S]*?\*/`);
const KINDS = ['note', 'str', 'num', 'word'] as const;

export function highlight(text: string, lang: string): ReactNode {
  const pattern = HASH.has(lang) ? BY_HASH : SLASH.has(lang) ? BY_SLASH : null;
  if (!pattern) return text;
  const out: ReactNode[] = []; let last = 0;
  for (const m of text.matchAll(pattern)) {
    out.push(text.slice(last, m.index), <span key={m.index} className="tok" data-tok={KINDS[m.slice(1).findIndex(g => g !== undefined)]}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  return [...out, text.slice(last)];
}
