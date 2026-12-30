// floor.sh 拆不准 ssh 后面那层引号，这几个命令交给这里判：印出第一个要拦的类别，没有就不印。
import { classifyFloorActions } from '../../policy/pdp.ts';

const command = process.argv.slice(2).map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
const allowed = (process.env.YUAN_FLOOR_ALLOW ?? '').split(',');
const hit = classifyFloorActions(command).find((a) => a === 'push' || !allowed.includes(a));
if (hit) console.log(hit);
