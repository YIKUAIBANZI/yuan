import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openMailbox, provider } from '../src/agent-bridge/mailbox.ts';
import { bridgeServer } from '../src/agent-bridge/server.ts';

const [file, name, command, arg, body, channel = 'default'] = process.argv.slice(2);
if (!file || !name || !command) throw new Error('用法：agent-bridge.ts <独立数据库> dots|muse|duet stdio|send|inspect');
const target = provider.parse(name);
process.umask(0o077);
const store = openMailbox(file);
const box = store.bind(target);
if (command === 'stdio') {
  const server = bridgeServer(store, target);
  server.server.onclose = store.close;
  await server.connect(new StdioServerTransport());
} else {
  try {
    if (command === 'send' && arg && body) console.log(JSON.stringify(box.send({ channel, kind: 'message', text: body, idempotency_key: arg })));
    else if (command === 'inspect' && arg) console.log(JSON.stringify(box.inspect(arg)));
    else throw new Error('send <幂等键> <正文> [频道] 或 inspect <消息 ID>');
  } finally {
    store.close();
  }
}
