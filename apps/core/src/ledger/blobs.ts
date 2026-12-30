// 工人读图时同一张图的 base64 会在一条事件里重复两三遍，没有地方读它，原样存会占掉半个账本。
export const withoutBlobs = (_key: string, value: unknown): unknown => {
  if (typeof value !== 'string' || value.length <= 4000) return value;
  const body = value.slice(/^data:[^,]{0,200};base64,/.exec(value)?.[0].length ?? 0);
  if (/[^A-Za-z0-9+/=]/.test(body)) return value;
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return `[二进制约 ${Math.round((body.length * 3 / 4 - padding) / 1024)} KB，没存]`;
};
