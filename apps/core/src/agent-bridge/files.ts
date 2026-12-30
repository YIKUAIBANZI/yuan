import { createHash } from 'node:crypto';
import { saveInbox } from '../agent/attachments.ts';
import { fileLine } from '@yuan/shared';
import { RELAY, type RelayFile } from './upload.ts';

const reason = (e: unknown) => e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e);

/** 中继上这条消息收到的文件；中继没给它开口子时是 undefined。 */
export async function relayFiles(provider: string, token: string, signal: AbortSignal, relay = RELAY): Promise<RelayFile[] | undefined> {
  const r = await fetch(`${relay}/${provider}/files`, { headers: { Authorization: 'Bearer ' + token }, signal });
  if (r.status === 401 || r.status === 404) return;
  if (!r.ok) throw Error('HTTP ' + r.status);
  return (await r.json() as { files: RelayFile[] }).files;
}

/** 把文件拉回收件夹，返回接在回信后面的几行。取不到也照样交正文，写明原始报错。 */
export async function collectFiles(dataDir: string, provider: string, token: string, relay = RELAY): Promise<string[]> {
  // 小 d 的隧道一次调用最多 120 秒，留出回写的时间。
  const signal = AbortSignal.timeout(90_000);
  let files: RelayFile[] | undefined;
  try { files = await relayFiles(provider, token, signal, relay); }
  catch (e) { return [`[附件没取到] 没连上中继，不清楚有没有附件：${reason(e)}`]; }
  const lines: string[] = [];
  for (const f of files ?? []) {
    try {
      const r = await fetch(`${relay}/${provider}/files/${f.file_id}`, { headers: { Authorization: 'Bearer ' + token }, signal });
      if (!r.ok) throw Error('HTTP ' + r.status);
      const bytes = Buffer.from(await r.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== f.file_id) throw Error('SHA-256 对不上');
      lines.push(fileLine(saveInbox(dataDir, f.name, bytes)));
    } catch (e) { lines.push(`[附件没取到] ${f.name}：${reason(e)}`); }
  }
  return lines;
}
