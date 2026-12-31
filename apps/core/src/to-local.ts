import { Agent, Dispatcher1Wrapper } from 'undici';

// fetch 不让改 Host，只能用看板的地址；Windows 不认 *.localhost，所以自己指到本机。
// Node 自带的 fetch 还是上一代 undici，要包一层才认，类型也对不上。
export const toLocal = { dispatcher: new Dispatcher1Wrapper(new Agent({ connect: { lookup: (_host, o, done) => { if (o.all) done(null, [{ address: '127.0.0.1', family: 4 }]); else done(null, '127.0.0.1', 4); } } })) } as object as RequestInit;
