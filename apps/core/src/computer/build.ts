// 起元自己的 Chrome 之前由 run/browser/chrome 叫一声：助手没编过或旧了就现编。用法：node build.ts <数据目录>。
import { buildHelper } from './helper.ts';

await buildHelper(process.argv[2] as string);
