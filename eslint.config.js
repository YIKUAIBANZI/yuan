import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // 仓库里的 worktree 各带一份 tsconfig，不排除的话解析器分不清根目录，全仓库报错。
  // docs 下是设计稿里给浏览器直接跑的脚本，不是产品代码。
  // eval/tasks 下是评测题的夹具仓库，故意带着要被修的毛病，也不是产品代码。
  // apps/mac/build 是打出来的 app，里面有一整份 core 源码。
  { ignores: ['**/node_modules/**', '**/dist/**', '.claude/**', 'docs/**', 'eval/tasks/**', 'apps/mac/build/**'] },
  js.configs.recommended,
  tseslint.configs.strict,
  // 扩展是 Chrome 直接跑的脚本，不过 TypeScript，全局变量在这里报名。
  { files: ['apps/chrome/**'], languageOptions: { globals: { chrome: 'readonly', WebSocket: 'readonly', crypto: 'readonly', setTimeout: 'readonly' } } },
);
