import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import type { ToolEnv, YuanTool } from '../types.ts';
import { absolute, canRead, canReadOpen, canWrite, canWriteOpen, TEMPLATES_DIR } from './paths.ts';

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
  const read = createReadTool(env.hands.workspace, {
    operations: {
      readFile: (p) => readFile(readable(p)),
      access: (p) => access(readable(p), constants.R_OK),
      detectImageMimeType: async () => null,
    },
  });
  const write = createWriteTool(env.hands.workspace, {
    operations: {
      writeFile: (p, content) => writeFile(writable(p), content, 'utf8'),
      mkdir: async (dir) => { await mkdir(writable(dir), { recursive: true }); },
    },
  });
  return [{ ...read, name: 'read_file' }, { ...write, name: 'write_file', description: `${write.description} 给主人看的成篇文档照 ${TEMPLATES_DIR}/report.md 或 report.html 的版式写，他点名要别的样子就照他的。` }] as YuanTool[];
}
