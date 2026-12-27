// 假 Jev：只答 POST /v1/systemone。回的形状同时满足 core 的意图旁路（apps/core/src/agent/intent.ts）和接话判断（ack.ts 的 jevSchema）。
// reject 设上时回 401，演密钥不对。
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeJev = { url: string; requests: { auth: string | undefined; model: string }[]; reject: boolean; close: () => Promise<void> };

export async function startFakeJev(): Promise<FakeJev> {
  const jev: FakeJev = { url: '', requests: [], reject: false, close: async () => {} };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString(); });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/systemone') { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw) as { model: string };
      jev.requests.push({ auth: req.headers.authorization, model: body.model });
      if (jev.reject) { res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid api key"}'); return; }
      const choice = (pick: string) => ({ type: 'choice', choice: pick, confidence: 0.9, probabilities: { [pick]: 0.9 } });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: body.model, usage: { input_tokens: 100, output_tokens: 10 },
        answers: { kind: choice('chat'), risk: choice('none'), episode: choice('new'), needsInfo: { type: 'noul', noul: 0.1 }, cheapOk: { type: 'noul', noul: 0.8 }, ack: { type: 'noul', noul: 0.1 } },
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  jev.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  jev.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return jev;
}
