import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { htmlToMarkdown } from '../agent/hands/page.ts';
import { searchWeb, type WebDeps } from '../agent/hands/search.ts';
import { publicAddress } from './dots-events.ts';

export function publicUrl(raw: string) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !/\.[a-z]{2,}$/i.test(u.hostname) || raw.length > 1024) return;
    u.hash = '';
    return u.href;
  } catch { return; }
}

export function links(text: string) {
  return [...new Set((text.match(/https:\/\/[^\s<>"'，。；、）】\])]+/gi) ?? [])
    .map(s => publicUrl(s.replace(/[.,;]+$/, ''))).filter((s): s is string => !!s))];
}

// 外部助手提供的 URL 不可信。只读公开 HTTPS，固定解析结果，不跟随跳转或携带凭据。
export async function resolvePublic(host: string, local: string) {
  let address = local;
  // 代理的 fake-IP 不可直接放行。仅在这个网段重新查询公网 A 记录，连接仍钉在校验过的地址上。
  if (/^198\.(18|19)\./.test(local)) {
    const r = await fetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(host), {
      redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw Error('resolution_failed');
    const data = await r.json() as { Answer?: { type: number; data: string }[] };
    address = data.Answer?.find(a => a.type === 1)?.data ?? '';
  }
  if (!publicAddress(address) || Number(address.split('.')[0]) >= 224) throw Error('blocked');
  return address;
}

async function read(url: string) {
  const safe = publicUrl(url);
  if (!safe) throw Error('invalid_url');
  const host = new URL(safe).hostname;
  const address = await resolvePublic(host, (await lookup(host, { family: 4 })).address);
  return new Promise<string>((resolve, reject) => {
    get(safe, { agent: false, family: 4, lookup: (_, __, cb) => cb(null, address, 4),
      signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html,text/plain' },
    }, res => {
      res.on('error', reject);
      if (res.statusCode !== 200 || !/^text\/(html|plain)/i.test(res.headers['content-type'] ?? '')) {
        res.destroy(Error('unavailable'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > 1_500_000) res.destroy(Error('oversize'));
      });
      res.on('end', () => {
        try {
          const bytes = Buffer.concat(chunks);
          const gb = /charset=["']?gb/i.test((res.headers['content-type'] ?? '') + bytes.toString('ascii',0,2048));
          const data = new TextDecoder(gb ? 'gb18030' : 'utf-8').decode(bytes);
          const text = data.includes('<') ? htmlToMarkdown(data) : data;
          if (text.length < 120) throw Error('thin');
          resolve(text.slice(0, 2400));
        } catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}

export function evidenceTools(deps: WebDeps) {
  return { read, search: async (query: string) =>
    (await searchWeb({ query, count: 5 }, deps, AbortSignal.timeout(25000))).hits.map(h => h.url) };
}
