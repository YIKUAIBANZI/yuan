import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import type { ToolEnv, YuanTool } from '../types.ts';
import { absolute, canRead, canReadOpen, canWrite, canWriteOpen, TEMPLATES_DIR } from './paths.ts';
import { createRead, createWrite, imageMime } from './pi-files.ts';

// 名字、说明、参数照抄 pi 的 read 和 write：真读写才加载 pi。升级 pi 时对不上，hands-files 的测试会红。
const constrainedSampling = { type: 'json_schema', strict: 'prefer' } as const;
const READ = {
  name: 'read_file',
  label: 'read',
  description: 'Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.',
  parameters: {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
      offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
      limit: { type: 'number', description: 'Maximum number of lines to read' },
    },
  },
  constrainedSampling,
};
const WRITE = {
  name: 'write_file',
  label: 'write',
  description: `Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories. 给主人看的成篇文档照 ${TEMPLATES_DIR}/report.md 或 report.html 的版式写，他点名要别的样子就照他的。`,
  parameters: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Path to the file to write (relative or absolute)' },
      content: { type: 'string', description: 'Content to write to the file' },
    },
  },
  constrainedSampling,
};

// pi 的工具拿到的是解析后的绝对路径；这里再过一遍 realpath，符号链接逃不出去。
export function filesTools(env: ToolEnv): YuanTool[] {
  const [readOk, writeOk] = env.sandbox ? [canRead, canWrite] : [canReadOpen, canWriteOpen];
  const readable = (p: string) => {
    const abs = absolute(env.hands, p);
    if (!readOk(env.hands, abs)) throw new Error(`读不了：${p} 不在能读的范围`);
    return abs;
  };
  const writable = (p: string) => {
    const abs = absolute(env.hands, p);
    if (!writeOk(env.hands, abs)) throw new Error(`写不了：${p} 不在可写范围`);
    return abs;
  };
  const read = async () => createRead(env.hands.workspace, {
    operations: {
      readFile: (p) => readFile(readable(p)),
      access: (p) => access(readable(p), constants.R_OK),
      detectImageMimeType: (p) => imageMime(readable(p)),
    },
    // 图跟着工具结果进账本，压到 1 MB 以内。
    resizeOptions: { maxBytes: 1024 * 1024 },
  });
  const write = async () => createWrite(env.hands.workspace, {
    operations: {
      writeFile: (p, content) => writeFile(writable(p), content, 'utf8'),
      mkdir: async (dir) => { await mkdir(writable(dir), { recursive: true }); },
    },
  });
  return [
    { ...READ, execute: async (id: string, params: { path: string; offset?: number; limit?: number }, signal?: AbortSignal) => (await read()).execute(id, params, signal) },
    { ...WRITE, execute: async (id: string, params: { path: string; content: string }, signal?: AbortSignal) => (await write()).execute(id, params, signal) },
  ] as YuanTool[];
}
