// 一台走网页授权的远端连接器在 SDK 眼里的样子：令牌和注册信息存钥匙串，授权中途的东西只放内存。
import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { BlobStore } from '../secrets.ts';

// SDK 存下去的两样都带 issuer，原样存、原样读回，它靠这个认是不是同一家授权服务器。
type Stored = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens };

/** redirect：最近一次 SDK 要主人去点的授权页，带着 state。refused：对方回过 401。down：最近一次回的是 5xx。 */
export type McpOAuth = OAuthClientProvider & {
  redirect?: URL;
  refused?: true;
  down?: boolean;
  saveClientInformation: NonNullable<OAuthClientProvider['saveClientInformation']>;
  invalidateCredentials: NonNullable<OAuthClientProvider['invalidateCredentials']>;
};

/** own：主人自备的客户端。SDK 续期撞上「不认识这个客户端」会让人把它删了重新登记，可这种没处登记：只丢令牌，客户端留着。 */
export function mcpOAuth(account: string, secrets: BlobStore, callbackUrl: () => string, own = false): McpOAuth {
  // 传输层每个请求都要 tokens()：只在头一回读钥匙串。
  let stored: Promise<Stored> | undefined;
  const load = () => (stored ??= secrets.get(account).then((text) => (text ? JSON.parse(text) as Stored : {})));
  const write = async (change: (s: Stored) => Stored) => {
    const next = change(await load());
    stored = Promise.resolve(next);
    await (next.client || next.tokens ? secrets.set(account, JSON.stringify(next)) : secrets.delete(account));
  };
  let verifier = '';
  let discovery: OAuthDiscoveryState | undefined;
  const provider: McpOAuth = {
    get redirectUrl() { return callbackUrl(); },
    get clientMetadata() {
      // 2026-07-28 版规范要求回调在本机的客户端写明 application_type；SDK 的类型还没有这个字段，先放进变量才过得了多余字段检查。
      const metadata = { application_type: 'native', client_name: '元 YUAN', redirect_uris: [callbackUrl()], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
      return metadata;
    },
    // 回调地址里的 state 是防伪的唯一凭据。
    state: () => randomBytes(32).toString('base64url'),
    clientInformation: async () => (await load()).client,
    saveClientInformation: (client) => write((s) => ({ ...s, client })),
    tokens: async () => (await load()).tokens,
    // 续期的回应可以不写 scope，意思是没变：留住原来那份，不然分不清给了哪些权限。
    saveTokens: (tokens) => write((s) => ({ ...s, tokens: { ...(s.tokens?.scope !== undefined && { scope: s.tokens.scope }), ...tokens } })),
    redirectToAuthorization: (url) => { provider.redirect = url; },
    saveCodeVerifier: (v) => { verifier = v; },
    codeVerifier: () => verifier,
    saveDiscoveryState: (state) => { discovery = state; },
    discoveryState: () => discovery,
    invalidateCredentials: async (scope) => {
      if (own && (scope === 'all' || scope === 'client')) await write(({ client }) => ({ client }));
      else if (scope === 'all') await write(() => ({}));
      else if (scope === 'client') await write(({ tokens }) => ({ tokens }));
      else if (scope === 'tokens') await write(({ client }) => ({ client }));
      else if (scope === 'verifier') verifier = '';
      else discovery = undefined;
    },
  };
  return provider;
}
