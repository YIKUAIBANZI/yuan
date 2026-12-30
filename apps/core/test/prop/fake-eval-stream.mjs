// 评测 claude 臂的假 CLI：argv 头一个是剧本文件，收到主人的话就把剧本里的消息原样吐出来。
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';

const [script, ...flags] = process.argv.slice(2);
writeFileSync(`${script}.argv`, JSON.stringify(flags));
createInterface({ input: process.stdin }).on('line', (line) => {
  if (JSON.parse(line).type !== 'user') return;
  for (const m of JSON.parse(readFileSync(script, 'utf8'))) process.stdout.write(`${JSON.stringify(m)}\n`);
}).on('close', () => process.exit(0));
