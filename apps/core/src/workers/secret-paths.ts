// 密钥、凭据、别的程序的私有数据：任务内临时授权永远不放这些。按路径里的名字认，软链先解成真实路径再来问。
import { closeSync, openSync, readSync } from 'node:fs';
import { slashed } from '../platform/paths.ts';

const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.gcloud', '.git', '.claude', '.codex', '.gemini', '.password-store', 'keychains', 'cookies', 'secrets', '.secrets', 'credentials']);
const SECRET_PAIRS = [['.config', 'gcloud'], ['.config', 'gh'], ['.config', 'op'], ['library', 'application support'], ['library', 'containers'], ['library', 'group containers'], ['library', 'mail'], ['library', 'messages'], ['library', 'safari'], ['yuan-eval', 'heldout']];
// Windows 上别的程序的私有数据都在 C:/Users/<名字>/AppData 底下，系统临时目录也在里面，那个不算。
const appData = (path: string) => /^[a-z]:\/users\/[^/]+\/appdata\/(?!local\/temp(?:\/|$))/i.test(path);
const SECRET_FILE = /^(?:\.env.*|.*\.env|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx|keychain|keychain-db|mobileprovision)|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.htpasswd|\.mcp\.json|auth\.json|kaggle\.json|client_secret.*|service[-_]?account.*\.json|(?:.*[-_.])?(?:credentials?|secrets?|tokens?|passwords?|passwd|private[-_]?key|api[-_]?keys?|mnemonic|seed[-_]?phrase)(?:\.(?:json|ya?ml|toml|ini|txt|csv|conf|cfg|xml|md|plist))?)$/i;

export function secretPath(path: string): boolean {
  if (appData(slashed(path))) return true;
  const parts = slashed(path).split('/').filter(Boolean).map((p) => p.toLowerCase());
  return parts.some((p) => SECRET_DIRS.has(p) || SECRET_FILE.test(p))
    || SECRET_PAIRS.some(([a, b]) => parts.some((p, i) => p === a && parts[i + 1] === b));
}
const KEY_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.password-store']);
/** 往别的电脑搬时算密钥的路径，公钥不算；那头可能是 Windows，两种斜杠都认。 */
export function keyFile(path: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean).map((p) => p.toLowerCase());
  const name = parts.at(-1) ?? '';
  return !name.endsWith('.pub') && (parts.some((p) => KEY_DIRS.has(p)) || SECRET_FILE.test(name));
}
/** 名字看不出来的私钥：看文件开头。 */
export function holdsPrivateKey(file: string): boolean {
  const fd = openSync(file, 'r');
  try { const head = Buffer.alloc(4096); return head.toString('latin1', 0, readSync(fd, head, 0, head.length, 0)).includes('PRIVATE KEY-----'); }
  finally { closeSync(fd); }
}
