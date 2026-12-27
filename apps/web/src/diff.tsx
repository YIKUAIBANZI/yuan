import type { ChangesResponse } from '@yuan/shared';

type Line = { kind: 'add' | 'del' | 'hunk' | 'ctx'; text: string };
type FileDiff = { name: string; lines: Line[] };
// git 自己的文件头，对看改动没用。
const NOISE = /^(?:index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to)/;

/** 统一 diff 按文件切开，每行标上是加、是减、是位置还是原样。 */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  for (const line of text.split('\n')) {
    const head = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (head) { files.push({ name: head[1] as string, lines: [] }); continue; }
    const current = files.at(-1);
    if (!current || NOISE.test(line)) continue;
    current.lines.push({ kind: line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx', text: line });
  }
  for (const file of files) while (file.lines.at(-1)?.text === '') file.lines.pop();
  return files;
}

/** 任务的改动：提交和统计在上，下面按文件一块一块列，加减行上底色。 */
export function DiffView({ changes }: { changes: ChangesResponse }) {
  if (!changes.available) return <p className="card-note" role="status">{changes.reason}</p>;
  const head = [changes.path, changes.log, changes.stat, changes.uncommitted].filter(Boolean).join('\n').trim();
  return <div className="diff" aria-label="改动">
    {head && <pre className="diff-head">{head}</pre>}
    {parseDiff(changes.diff ?? '').map(file => <section key={file.name} className="diff-file" aria-label={file.name}>
      <p className="diff-name">{file.name}</p>
      <pre className="diff-lines">{file.lines.map((line, n) => <span key={n} className="diff-line" data-kind={line.kind}>{line.text || ' '}</span>)}</pre>
    </section>)}
    {changes.truncated && <p className="card-note">改动过长，仅显示部分内容</p>}
  </div>;
}
