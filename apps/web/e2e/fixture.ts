import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, connect } from 'node:net';
import type { Socket } from 'node:net';
import { createCore } from '../../core/src/start.ts';
import { createPairCode } from '../../core/src/pairing.ts';
import { Ledger } from '../../core/src/ledger/db.ts';
import { Tickets } from '../../core/src/ledger/tickets.ts';
import { MemoryWriter } from '../../core/src/memory/writer.ts';
import { AcpAdapter } from '../../core/src/workers/acp-adapter.ts';
import { removeTicketTmp } from '../../core/src/workers/sandbox.ts';
import { git } from '../../core/src/workers/worktree.ts';
import { workersSchema } from '../../core/src/workers/registry.ts';
import { testConfig, saveConfig } from '../../core/test/helpers.ts';
import { startFakeLLM, createGate } from '../../core/test/fakes/fake-llm.ts';
import { agentOf, findIn, makeAgent } from '../../core/src/agent/brain/catalog.ts';
import { ClaudeCodeBrain } from '../../core/src/agent/brain/claude.ts';
import { CodexBrain } from '../../core/src/agent/brain/codex.ts';
import { AcpBrain } from '../../core/src/agent/brain/acp.ts';
import { DualBrain } from '../../core/src/agent/brain/dual.ts';
import { PiBrain } from '../../core/src/agent/brain/pi.ts';
import type { CliBrains } from '../../core/src/agent/brain/chain.ts';
import { fakeChannels } from './fake-channels.ts';
import type { FakeChannel } from './fake-channels.ts';
import { fakeDesktop } from '../../core/src/platform/fake.ts';
import { fakeKeychain } from './fake-keychain.ts';
import type { CatalogEntry } from '../../core/src/agent/mcp-catalog.ts';
import { CATALOG } from '../../core/src/agent/mcp-catalog.ts';
import { startFakeOauthMcp } from '../../core/test/fakes/fake-oauth-mcp.ts';
import type { FakeOauthMcp, FakeTool } from '../../core/test/fakes/fake-oauth-mcp.ts';
import { startFakeBearerMcp } from '../../core/test/fakes/fake-bearer-mcp.ts';
import type { FakeBearerMcp } from '../../core/test/fakes/fake-bearer-mcp.ts';
import { startFakeMcpRegistry } from '../../core/test/fakes/fake-mcp-registry.ts';
import type { FakeMcpRegistry } from '../../core/test/fakes/fake-mcp-registry.ts';

const fakeNotes = fileURLToPath(new URL('../../core/test/fakes/fake-notes-mcp.ts', import.meta.url));
const fakeAgent = fileURLToPath(new URL('../../core/test/fake-acp-agent.ts', import.meta.url));
const fakeCli = (name: string) => fileURLToPath(new URL(`../../core/test/fakes/fake-${name}.mjs`, import.meta.url));
/** 两家前台 CLI 各演哪出（假 CLI 的 --scenario）；claude 写 'acp' 是原生没装、走 ACP；null 时不接 CLI，只有 DeepSeek，不起本机真的 claude/codex。 */
export type BrainScene = { claude: string; codex: string } | null;

/** 与check-step2-browser相同的TCP断线方法；core仍核验自己的Host/Origin端口。 */
async function tcpProxy(target: number) {
  const sockets = new Set<Socket>(); let dropping = false; let port = 0;
  const server = createServer(client => {
    client.on('error', () => {});
    if (dropping) { client.destroy(); return; }
    const upstream = connect(target, '127.0.0.1');
    sockets.add(client); sockets.add(upstream);
    upstream.on('error', () => client.destroy());
    let pending=Buffer.alloc(0);let remaining=0;
    client.on('data',data=>{
      pending=Buffer.concat([pending,data]);
      while(pending.length){
        if(remaining>0){const n=Math.min(remaining,pending.length);upstream.write(pending.subarray(0,n));pending=pending.subarray(n);remaining-=n;continue;}
        const end=pending.indexOf('\r\n\r\n');if(end<0)return;
        const header=pending.subarray(0,end+4).toString('latin1');pending=pending.subarray(end+4);
        // 浏览器JSON请求使用Content-Length；明确拒绝未实现的chunked，而不是错误代理。
        if(/^transfer-encoding:/im.test(header)){client.destroy(new Error('测试代理不接受chunked请求'));return;}
        remaining=Number(/^content-length:\s*(\d+)/im.exec(header)?.[1]??0);
        upstream.write(Buffer.from(header.replaceAll(`yuan.localhost:${port}`,`yuan.localhost:${target}`),'latin1'));
      }
    });
    upstream.on('data', data => client.write(data));
    const close = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('close', close); upstream.on('close', close);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('TCP代理未监听'); port = address.port;
  return { port, cut: () => { dropping = true; for (const socket of sockets) socket.destroy(); }, restore: () => { dropping = false; },
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); },
  };
}
export type Yuan = {
  channels: Record<'telegram'|'feishu'|'weixin'|'whatsapp', FakeChannel>;
  /** core 看到的主目录。GitHub 点一下就连要有 .config/gh/hosts.yml，默认没有。 */
  home: string; data: string; repo: string; ledger: Ledger; writer: MemoryWriter; tickets: Tickets;
  modelKeys: Map<string, string>;
  keychain: Map<string, string>;
  mcpSecrets: Map<string, string>; oauth: FakeOauthMcp; /** 要填钥匙的几家连到它；bearer.key 是对的钥匙。 */ bearer: FakeBearerMcp;
  /** 假的 MCP 登记处：state.rows 是名单，state.down 演连不上。 */
  mcpRegistry: FakeMcpRegistry;
  mac: ReturnType<typeof fakeDesktop>;
  llm: Awaited<ReturnType<typeof startFakeLLM>>; proxy: Awaited<ReturnType<typeof tcpProxy>>;
  open: (page: Page) => Promise<void>; send: (page: Page, text: string) => Promise<void>;
  dispatch: (page: Page, title?: string) => Promise<string>;
  /** 假的 ACP 登记处：改 agents 就是改登记处的名单；expire 让 core 的 5 分钟缓存过期，下次再拉就是新名单。 */
  registry: { agents: unknown[]; expire: () => void };
  /** 假的下载：url → 字节；没放进去的 url 下不了。 */
  downloads: Map<string, Buffer>;
};
/** fresh：全新的数据目录，没聊过、没配模型、没有等着的事。 */
export const test = base.extend<{ yuan: Yuan; workerScene: string; brainScene: BrainScene; fresh: boolean; oauthTools: Record<string, FakeTool[]> }>({
  fresh: [false, { option: true }],
  workerScene: ['slow-cancel', { option: true }],
  brainScene: [null, { option: true }],
  // 假的授权服务里哪一家换一套工具；不给就是它自带的那两个。
  oauthTools: [{}, { option: true }],
  yuan: async ({ workerScene, brainScene, fresh, oauthTools }, use) => {
    const root = mkdtempSync(join(tmpdir(), 'yuan-board-e2e-')); const data = join(root, 'data'); const repo = join(root, 'repo');
    const registry: Yuan['registry'] = { agents: [], expire: () => { skew += 6 * 60_000; } };
    const downloads: Yuan['downloads'] = new Map();
    let skew = 0; const realNow = Date.now; Date.now = () => realNow() + skew;
    let llm: Yuan['llm'] | undefined; let core: Awaited<ReturnType<typeof createCore>> | undefined;
    let proxy: Yuan['proxy'] | undefined; let ledger: Ledger | undefined; let oauth: FakeOauthMcp | undefined; let bearer: FakeBearerMcp | undefined; let mcpRegistry: FakeMcpRegistry | undefined;
    const gates: ReturnType<typeof createGate>[] = [];
    const failures:unknown[]=[];
    try {
      llm = await startFakeLLM();
      oauth = await startFakeOauthMcp(oauthTools); const fakeOauth = oauth;
      bearer = await startFakeBearerMcp('e2e-right-key'); const fakeBearer = bearer;
      mcpRegistry = await startFakeMcpRegistry(); const fakeRegistry = mcpRegistry;
      const config = testConfig(data, llm.baseUrl); config.agent.name = '元'; config.memory.recent_raw_messages = 20;
      if (fresh) config.models = { ...config.models, router: null, fallback: null };
      mkdirSync(repo); config.hands.read = [repo]; saveConfig(data, config);
      git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']);
      // 假工人按沙盒档回 init（permissionMode default）。工人表跟模型页走，默认连着 claude，派给 claude-code 就落到下面的 workerAdapter 替身。
      const workers = workersSchema.parse({ sandbox: true, claude: process.execPath, bash_allow: [], completion: { default_code_criteria: [] } });
      writeFileSync(join(data,'config/workers.yaml'), JSON.stringify(workers));
      ledger = new Ledger(data);
      // 同一core进程内准备测试数据；只在core启动前写归档，保持唯一MemoryWriter。
      const writer = new MemoryWriter({ dataDir:data,deviceId:config.agent.device_id,timezone:config.timezone });
      if (!fresh) {
      const original = writer.user('线索的原消息', 'thr-e2e'); ledger.recordUser(original);
      writer.assistant('线索的回复','turn-e2e-thread',[original.event_id],'thr-e2e');
      // recordUser已建线索行，这里只补标题。
      ledger.db.prepare("UPDATE threads SET title='线索验收' WHERE id='thr-e2e'").run();
      // 准备已完成的历史轮次，超过看板最近20条窗口；目录跳转需要补拉原消息。
      for(let i=0;i<25;i++){const event=writer.user(`历史占位 ${i}`);ledger.recordUser(event);writer.assistant(`历史回复 ${i}`,`turn-e2e-${i}`,[event.event_id]);}
      ledger.db.prepare('UPDATE inbound SET processed=1').run();
      // 记忆页要有料：档案一条带出处（指向最早那句原话，在聊天窗口之外），偏好一条手写的没有出处。
      writeFileSync(join(data,'memory/profile.md'),`# Banz 档案\n\n## 作息\n- [stated] 工作日七点起 <!-- m:01E2EAAAAAAAAAAAAAAAAAAAAA src:${original.event_id} at:${original.occurred_at} by:yuan -->\n`);
      writeFileSync(join(data,'memory/preferences.md'),`# Banz 偏好\n\n## 沟通\n- [stated] 回话要短\n`);
      writer.commitHumanEdits();
      // 故意反序落库，让后端排序退回插入顺序时必败。
      // 占位卡按 b 的形状：一句谁要做什么（提问给原话、告警说卡在哪一步）。
      const samples:Record<string,unknown>={question:{question:'排序样本：要不要保留旧接口？'},alert:'任务分发失败，已尝试 5 次',approval:{text:'排序样本：推送到 main 分支'}};
      for(const kind of ['question','alert','approval'])ledger.db.prepare("INSERT INTO inbox_items VALUES(?,?,NULL,?,'open',?)").run(`e2e-${kind}`,kind,JSON.stringify(samples[kind]),new Date().toISOString());
      }
      const modelKeys = new Map<string, string>(); const mcpSecrets = new Map<string, string>();
      // 钥匙串用内存替身：看板接 Jev 会存、删 yuan/jev-key。
      const { entries: keychain, runSecurity } = fakeKeychain();
      // gh 用假的，排在最前面：碰不到这台机器上真的那个。
      const tools = join(root, 'tools'); mkdirSync(tools);
      writeFileSync(join(tools, 'gh'), `#!/bin/sh\necho ${fakeBearer.key}\n`, { mode: 0o755 });
      const env = { PATH:`${tools}:${process.env.PATH}`, HOME:root, YUAN_TEST_KEY:'fake-only-not-a-real-key' };
      const bin = join(root, 'bin'); mkdirSync(bin);
      for (const name of ['hermes', 'pi']) writeFileSync(join(bin, name), '', { mode: 0o755 });
      // 登记处的 npx 条目照 `npx -y <包>` 起：假 npx 不管参数，直接起假的 ACP 对端。
      writeFileSync(join(bin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${fakeCli('acp-brain')}" --mode=bare\n`, { mode: 0o755 });
      const fake=fakeChannels();
      // 碰 Mac 的地方用假的，不动真系统；家目录是临时目录，有个 Desktop 让元的可读范围和真机一样。
      // 聊天里拖进来的「笔记」文件夹：假 Spotlight 按名字只找到家目录下这一个。
      for (const d of ['Desktop', 'Downloads', '笔记']) mkdirSync(join(root, d));
      const mac = fakeDesktop({ found: { 笔记: [join(root, '笔记')] } });
      core = await createCore({desktop:mac,runSecurity,channels:fake.factories,modelKeys:{get:async id=>modelKeys.get(id),set:async(id,key)=>{modelKeys.set(id,key);},delete:async id=>{modelKeys.delete(id);}},mcpSecrets:{get:async a=>mcpSecrets.get(a),set:async(a,t)=>{mcpSecrets.set(a,t);},delete:async a=>{mcpSecrets.delete(a);}},mcpCatalog:CATALOG.map((e):CatalogEntry=>'fields' in e?{...e,
        // 凭本机登录直接连的那家（GitHub）指到假服务上：主机也得跟着改，不然 core 认它不是这一家。
        ...(e.login&&{host:new URL(fakeBearer.url).host}),spec:v=>e.fields.length===0?{command:process.execPath,args:[fakeNotes],env:{FAKE_NOTES_LOG:join(root,'notes.log')}}:{url:fakeBearer.url,headers:{Authorization:`Bearer ${Object.values(v).at(-1) ?? ''}`}}}:{...e,url:e.client?fakeOauth.ownUrl(e.id):fakeOauth.url(e.id)}),mcpRegistry:fakeRegistry.url,mcpProfileUrl:fakeOauth.profileUrl,dataDir:data,orphanTmpRoot:join(root,'orphan-tmp'),env,port:0,output:()=>{},cancelGraceMs:2000,
        // 「本机」只有一个假 bin 目录：里面的 hermes、pi 被扫到，点「连接」连到假对端。
        agentDirs: [bin],
        makeBrain: (id, base) => id === 'hermes' ? new AcpBrain({ ...base, kind: { id, command: process.execPath, args: [fakeCli('acp-brain'), '--mode=bare'], login: 'hermes model' } })
          : id === 'pi' ? new PiBrain({ ...base, bin: [process.execPath, fakeCli('pi'), '--scenario=normal'] })
          // 其余的只造假 bin 目录里起得来的（测试里加的命令、登记处的假 npx）；真机上装着的 claude、codex 不碰。
          : (() => { const path = findIn([bin], agentOf(id)?.command ?? ''); return path ? makeAgent(id, base, path) : undefined; })(),
        agentRegistry: async () => ({ agents: registry.agents }),
        agentDownload: async url => { const bytes = downloads.get(url); if (!bytes) throw new Error('下不到'); return new Response(new Uint8Array(bytes)); },
        brains: (base): CliBrains => brainScene ? {
          // 'acp'：本机没装 claude（原生起不来），退到假的 ACP 适配器；登录状态仍由假 claude 答。
          claude: brainScene.claude === 'acp'
            ? new DualBrain({ native: new ClaudeCodeBrain({ ...base, bin: [join(root, 'no-such-claude')] }),
              acp: new AcpBrain({ kind: 'claude', ...base, bin: [process.execPath, fakeCli('claude'), '--scenario=normal', `--log-dir=${data}`], command: { command: process.execPath, args: [fakeCli('acp-brain')] } }) })
            : new ClaudeCodeBrain({ ...base, bin: [process.execPath, fakeCli('claude'), `--scenario=${brainScene.claude}`, `--log-dir=${data}`] }),
          codex: new CodexBrain({ ...base, bin: [process.execPath, fakeCli('codex'), `--scenario=${brainScene.codex}`] }),
        } : {},
        workerAdapter:{
        // 直连子 agent（yuan-agent）也演成同一个假工人：真的那条要模型和沙盒配置，这里没有。
        start: input => new AcpAdapter({env:{PATH:process.env.PATH,HOME:root},command:{command:process.execPath,args:[fakeAgent,workerScene,join(root,'rpc.jsonl')]}}).start(input.adapter === 'yuan-agent' ? { ...input, adapter: 'claude-agent-acp', model: null, executable: process.execPath } : input),
      }});
      proxy = await tcpProxy(core.port);
      const activeLlm = llm; const activeProxy = proxy; const activeLedger = ledger; const tickets = new Tickets(ledger);
      const send = async(page:Page,text:string) => {
        await page.getByRole('combobox',{name:'写给元的消息',exact:true}).fill(text);
        await page.locator('form.composer').getByRole('button',{name:'发送',exact:true}).click();
      };
      await use({ modelKeys,keychain,mcpSecrets,oauth:fakeOauth,bearer:fakeBearer,mcpRegistry:fakeRegistry,home:root,mac,channels:fake.channels,data,repo,ledger:activeLedger,writer,tickets,llm:activeLlm,proxy:activeProxy,send,registry,downloads,
        open: async page => {
          // 和 yuan open、桌面端一样：写一张一次性码，带在 # 后面打开。
          const {code}=createPairCode(data);
          await page.goto(`http://yuan.localhost:${activeProxy.port}/#pair=${code}`,{timeout:15000});
          await expect(page.getByRole('combobox',{name:'写给元的消息',exact:true})).toBeVisible({timeout:15000});
        },
        dispatch: async(page,title='浏览器任务')=>{
          // gate确保卡片在浏览器建立SSE后才派工；模型仅为本地FakeLLM。
          const gate=createGate();gates.push(gate);
          activeLlm.plan.push({toolCalls:[{name:'dispatch_task',arguments:{title,goal:'本地替身验收',repo,worker:'claude-code'}}],pauseAfterChars:1,text:'记',gate},{text:'任务已经记下'});
          await send(page,`派任务 ${title}`);gate.release();
          await expect(page.getByLabel(`工人任务：${title}`,{exact:true})).toBeAttached({timeout:20000});
          const id=await page.getByLabel(`工人任务：${title}`,{exact:true}).getAttribute('data-task-id');if(!id)throw new Error('任务id缺失');return id;
        },
      });
    } catch(error) {
      failures.push(error);
    } finally {
      Date.now = realNow;
      for(const gate of gates)gate.release();
      for(const close of [()=>proxy?.close(),()=>core?.close(),()=>llm?.close(),()=>oauth?.close(),()=>bearer?.close(),()=>mcpRegistry?.close()]){
        try{await close();}catch(error){failures.push(error);}
      }
      try{if(ledger){for(const row of ledger.db.prepare('SELECT id FROM tickets').all() as {id:string}[])removeTicketTmp(row.id);ledger.close();}}catch(error){failures.push(error);}
      // 刚关掉的子进程可能还在写最后几个文件，删到一半目录又不空了：隔一会儿再删。
      try{rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch(error){failures.push(error);}
    }
    if(failures.length)throw new AggregateError(failures,'E2E场景或临时服务失败');
  },
});
/** 直接写一份进行中的计划（不经模型）：步骤依次相接，第一个没完成的跟在已完成的后面。 */
export function seedPlan(ledger: Ledger, title: string, statuses: readonly string[]): string {
  const id = `plan-e2e-${Math.random().toString(36).slice(2, 8)}`; const now = new Date().toISOString();
  ledger.db.prepare("INSERT INTO plans (id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES (?,?,'thr-e2e','turn-e2e-plan','[]','active',1,?,?)").run(id, title, now, now);
  statuses.forEach((status, i) => ledger.db.prepare("INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(`${id}-s${i + 1}`, id, `s${i + 1}`, i, `第${i + 1}步`, `第${i + 1}步做完`, JSON.stringify({ worker: 'codex' }), JSON.stringify(i === 0 ? [] : [`s${i}`]), status, now));
  return id;
}
export { expect, createGate };
