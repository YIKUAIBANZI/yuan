// 只替 core 转调 chrome.* 接口、把事件报回去。规矩（认哪页、收进哪个组、什么时候关）都在 core：改了不用来这里重新加载扩展。
const CORE = 'ws://127.0.0.1:7788/chrome';

// 扩展不知道自己在哪个 Profile 里，也没权限问：给自己起个编号存着，core 靠它把这个 Profile 记住。
async function whoami() {
  const { id } = await chrome.storage.local.get('id');
  if (id) return id;
  const fresh = crypto.randomUUID();
  await chrome.storage.local.set({ id: fresh });
  return fresh;
}
let me;

const calls = {
  'tabs.query': (q) => chrome.tabs.query(q),
  'tabs.get': (id) => chrome.tabs.get(id),
  'tabs.create': (o) => chrome.tabs.create(o),
  'tabs.update': (id, o) => chrome.tabs.update(id, o),
  'tabs.reload': (id) => chrome.tabs.reload(id),
  'tabs.remove': (ids) => chrome.tabs.remove(ids),
  'tabs.group': (o) => chrome.tabs.group(o),
  'tabs.ungroup': (ids) => chrome.tabs.ungroup(ids),
  'tabGroups.query': (q) => chrome.tabGroups.query(q),
  'tabGroups.update': (id, o) => chrome.tabGroups.update(id, o),
  'windows.getAll': (q) => chrome.windows.getAll(q),
  'windows.create': (o) => chrome.windows.create(o),
  'debugger.attach': (target) => chrome.debugger.attach(target, '1.3'),
  'debugger.detach': (target) => chrome.debugger.detach(target),
  'debugger.sendCommand': (target, method, params) => chrome.debugger.sendCommand(target, method, params),
};

let socket;
const attached = new Set();
const report = (method, ...params) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ method, params })); };

chrome.tabs.onCreated.addListener((tab) => report('tabs.onCreated', tab));
chrome.tabs.onRemoved.addListener((id) => report('tabs.onRemoved', id));
chrome.tabs.onActivated.addListener((at) => report('tabs.onActivated', at));
chrome.debugger.onEvent.addListener((source, method, params) => report('debugger.onEvent', source, method, params));
chrome.debugger.onDetach.addListener((source, reason) => { attached.delete(source.tabId); report('debugger.onDetach', source, reason); });

async function connect() {
  const id = await (me ??= whoami());
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const s = socket = new WebSocket(`${CORE}?id=${id}`);
  s.onmessage = async ({ data }) => {
    const { id, method, params } = JSON.parse(data);
    // 没有编号的是 core 每二十秒的一声招呼：有来往，Chrome 才不把这个后台脚本停掉。
    if (id === undefined) return;
    try {
      const result = await calls[method](...params);
      if (method === 'debugger.attach') attached.add(params[0].tabId);
      s.send(JSON.stringify({ id, result }));
    } catch (e) { s.send(JSON.stringify({ id, error: e.message })); }
  };
  s.onclose = () => {
    // core 停了：把还接着的页放开，不然那条「正在调试」一直挂着。
    for (const tabId of attached) void chrome.debugger.detach({ tabId }).catch(() => {});
    attached.clear();
    setTimeout(connect, 3000);
  };
}

// 后台脚本闲着会被 Chrome 停掉，上面的重连跟着没了；闹钟每半分钟叫醒一次。
chrome.alarms.create('connect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.action.onClicked.addListener(connect);
connect();
