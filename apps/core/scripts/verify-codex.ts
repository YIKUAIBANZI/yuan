import { verifyCodex } from '../src/agent/brain/verify-codex.ts';
import { codexInstall } from '../src/workers/codex.ts';

const install = codexInstall();
const result = await verifyCodex([install.binary], install.cliVersion, process.argv[2]);
console.log('候选内置 Codex', result.version, result.models.join('、'));
console.log('仅验证了启动和列模型，未切换运行版本，未检查账号权限。');
