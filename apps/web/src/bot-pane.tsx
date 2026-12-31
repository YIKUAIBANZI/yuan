import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { BotBrain, BotView, BrainResponse, McpResponse, SkillsResponse, WorkerView } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { accountOf, calledAll, calledOf, together } from './accounts.ts';
import { NameEdit, ProfileCard, ProfileSwitch, type ProfileTabs } from './agent-pane.tsx';
import { Avatar } from './avatar.tsx';
import { botBrain, pickBrain, pickEffort, pickModel } from './bot-brain.ts';
import type { Bots } from './bots.ts';
import { excerpt } from './format.ts';
import { lastPart } from './paths.ts';
import { pickFolder } from './pick-folder.ts';
import { Icon } from './icon.tsx';
import { useMachine } from './machine.ts';
import type { Mood } from './look.tsx';
import { LookButton } from './look-page.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import type { BotPage } from './route.ts';
import { Switch } from './settings/parts.tsx';
import type { BoardRead } from './task-thread.tsx';
import type { WorkerLabel } from './workers.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

export const BOT_TITLES: Record<BotPage, string> = { 'bot-role': '岗位说明', 'bot-skills': '常用技能', 'bot-mcp': '连接器', 'bot-worker': '默认工人', 'bot-model': '模型', 'bot-folder': '资料文件夹', 'bot-pulse': '主动', 'bot-schedules': '定时', 'bot-look': '头像' };
const said = (e: unknown) => e instanceof Error ? e.message : String(e);

/** bot 的资料：大头像（点它去换）、名字（点上去就能改）；「配置」里岗位说明一张宽卡，常用技能、连接器、先派给、模型、资料文件夹、主动、定时各一张小卡。 */
export function BotProfile({ bot, bots, brain, tabs, schedules, read, onPage, workerLabel, mood }: {
  bot: BotView; mood: Mood; bots: Bots; brain: BrainResponse | null; tabs: ProfileTabs;
  /** 它的定时叫什么；还没读到是 null。 */
  schedules: string[] | null; read: BoardRead; onPage: (page: BotPage) => void; workerLabel: WorkerLabel;
}) {
  const [error, setError] = useState('');
  const servers = useMcp(read);
  const mcpLabels = servers ? calledAll(servers.filter(m => bot.mcp.includes(m.name)), servers) : undefined;
  const model = brain && botBrain(bot.brain, brain);
  const head = model && (model.head ?? model.yuan);
  // 重名 core 回 409 和一句话：框里留着主人打的字，下面摆那句话。
  const rename = (name: string) => { setError(''); return bots.patch(bot.id, { name }).catch((e: unknown) => { setError(said(e)); throw e; }); };
  return <div className="profile" aria-label={`${bot.name}的资料`}>
    <div className="profile-who" aria-label={`${bot.name}的名字`}>
      <LookButton onClick={() => onPage('bot-look')}><Avatar name={bot.name} size="l" mood={mood} live /></LookButton>
      <NameEdit key={bot.name} name={bot.name} onRename={rename} />
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <ProfileSwitch {...tabs} />
    {tabs.tab === 'runs' ? tabs.runs : <ul className="profile-cards">
      <ProfileCard wide icon="badge" tone={2} label={BOT_TITLES['bot-role']} body={excerpt(bot.role) || '未设置'} page="bot-role" onClick={() => onPage('bot-role')} />
      <ProfileCard icon="skills" tone={4} label={BOT_TITLES['bot-skills']} body={bot.skills.join('、') || '未设置'} page="bot-skills" onClick={() => onPage('bot-skills')} />
      <ProfileCard icon="connectors" tone={5} label={BOT_TITLES['bot-mcp']} body={bot.mcp.length ? mcpLabels : '跟随元'} page="bot-mcp" onClick={() => onPage('bot-mcp')} />
      <ProfileCard icon={bot.worker === null ? <YuanAvatar state="idle" size="row" animated={false} /> : <Avatar name={bot.worker} size="row" />} label={BOT_TITLES['bot-worker']} body={bot.worker === null ? '自动选择' : workerLabel(bot.worker)} page="bot-worker" onClick={() => onPage('bot-worker')} />
      <ProfileCard icon={head ? <ProviderIcon icon={head.icon} name={head.label} /> : 'models'} label={BOT_TITLES['bot-model']} body={model?.short} page="bot-model" onClick={() => onPage('bot-model')} />
      <ProfileCard icon="folder" tone={2} label={BOT_TITLES['bot-folder']} body={bot.folder.custom ? lastPart(bot.folder.label) : '默认'} page="bot-folder" onClick={() => onPage('bot-folder')} />
      <ProfileCard icon="runtime" tone={1} label={BOT_TITLES['bot-pulse']} body={bot.pulse.enabled ? '每日检查' : '已关闭'} page="bot-pulse" onClick={() => onPage('bot-pulse')} />
      <ProfileCard icon="clock" tone={3} label={BOT_TITLES['bot-schedules']} body={schedules ? schedules.join('、') || '暂无' : undefined} page="bot-schedules" onClick={() => onPage('bot-schedules')} />
    </ul>}
  </div>;
}

/** 接着的外部服务：进来读一次。 */
function useMcp(read: BoardRead) {
  const [servers, setServers] = useState<McpResponse['servers'] | null>(null);
  useEffect(() => {
    let on = true;
    void getJson<McpResponse>(read, '/api/settings/mcp').then(got => { if (got.ok && on) setServers(got.value.servers); });
    return () => { on = false; };
  }, [read]);
  return servers;
}

/** 技能：技能库里在用的全列，开着的排前面。排序按进来那一刻定，拨开关时行不跳。 */
export function BotSkills({ bot, bots, read }: { bot: BotView; bots: Bots; read: BoardRead }) {
  const [live, setLive] = useState<SkillsResponse['live'] | null>(null);
  const [first] = useState(() => new Set(bot.skills));
  const [error, setError] = useState('');
  // 进来读一次：这一页开着时技能库很少变，变了退出来再进就是新的。
  useEffect(() => {
    let on = true;
    void getJson<SkillsResponse>(read, '/api/skills').then(got => { if (got.ok && on) setLive(got.value.live); });
    return () => { on = false; };
  }, [read]);
  if (live === null) return null;
  const rows = [...live].sort((a, b) => Number(first.has(b.name)) - Number(first.has(a.name)));
  const toggle = (name: string) => {
    const next = bot.skills.includes(name) ? bot.skills.filter(s => s !== name) : [...bot.skills, name];
    setError('');
    void bots.patch(bot.id, { skills: next }).catch((e: unknown) => setError(said(e)));
  };
  return <>
    {error && <p className="form-error" role="alert">{error}</p>}
    <ul className="set-rows">
      {rows.map(s => <li key={s.name} className="set-row" data-skill={s.name}>
        <span className="skill-text"><span className="skill-title">{s.name}</span><span className="skill-line">{s.description}</span></span>
        <Switch on={bot.skills.includes(s.name)} label={s.name} onToggle={() => toggle(s.name)} />
      </li>)}
    </ul>
  </>;
}

/** 连接器：接着的外部服务全列，几个专岗可以共用一个。每行的状态照 core 的 mcpFor：开了的，元不再使用；一个都没开时，没人开的那些跟随元能用；开了任意一个，其余的就是「未开启」。 */
export function BotConnectors({ bot, bots, read, onConnect }: { bot: BotView; bots: Bots; read: BoardRead; onConnect: () => void }) {
  const servers = useMcp(read);
  const [error, setError] = useState('');
  if (servers === null) return null;
  const toggle = (name: string) => {
    setError('');
    void bots.patch(bot.id, { mcp: bot.mcp.includes(name) ? bot.mcp.filter(s => s !== name) : [...bot.mcp, name] }).catch((e: unknown) => setError(said(e)));
  };
  const others = (name: string) => bots.list.filter(b => b.id !== bot.id && b.mcp.includes(name)).map(b => b.name).join('、');
  const stateOf = (name: string) => {
    const who = others(name);
    if (bot.mcp.includes(name)) return who ? `与 ${who} 共用 · 元不再使用` : '元不再使用';
    if (who) return `未开启 · ${who} 使用中`;
    return bot.mcp.length ? '未开启' : '跟随元';
  };
  return <>
    {error && <p className="form-error" role="alert">{error}</p>}
    {servers.length === 0 && <button type="button" className="link-btn" onClick={onConnect}>去连接</button>}
    <ul className="set-rows">
      {together(servers).map(s => {
        const account = accountOf(s, servers);
        return <li key={s.name} className="set-row" data-mcp={s.name}>
          <span className="skill-text"><span className="skill-title">{s.label}</span>{account && <span className="skill-line">{account}</span>}<span className="skill-line">{stateOf(s.name)}</span></span>
          <Switch on={bot.mcp.includes(s.name)} label={calledOf(s, servers)} onToggle={() => toggle(s.name)} />
        </li>;
      })}
    </ul>
  </>;
}

/** 默认工人：派活时自动挑，或者固定某个工人。单选，点了就存。 */
export function BotWorker({ bot, bots, workers, workerLabel }: { bot: BotView; bots: Bots; workers: WorkerView[]; workerLabel: WorkerLabel }) {
  const [error, setError] = useState('');
  const pick = (worker: string | null) => {
    if (worker === bot.worker) return;
    setError('');
    void bots.patch(bot.id, { worker }).catch((e: unknown) => setError(said(e)));
  };
  const row = (worker: string | null, avatar: ReactNode, label: string, word?: string) =>
    <button key={worker ?? ''} type="button" role="radio" className="new-conv-agent" aria-checked={bot.worker === worker} onClick={() => pick(worker)}>
      {avatar}
      <span className="new-conv-agent-name">{label}</span>
      {word && <span className="new-conv-agent-word">{word}</span>}
      {bot.worker === worker && <Icon name="check" />}
    </button>;
  return <>
    <div className="new-conv-agents" role="radiogroup" aria-label={BOT_TITLES['bot-worker']}>
      {row(null, <YuanAvatar state="idle" size="row" animated={false} />, '自动选择')}
      {workers.map(w => row(w.name, <Avatar name={w.name} size="row" />, workerLabel(w.name), w.status.ok ? undefined : w.status.word))}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}

/** 资料文件夹：一张卡就是它现在用的那个，点开是系统的文件管理器。 */
export function BotFolderPage({ bot, bots, read }: { bot: BotView; bots: Bots; read: BoardRead }) {
  const { files } = useMachine();
  const [error, setError] = useState('');
  const run = (act: () => Promise<unknown>) => { setError(''); void act().catch((e: unknown) => setError(said(e))); };
  const change = async () => { const got = await pickFolder(read); if (got) await bots.patch(bot.id, { folder: got.path }); };
  return <>
    <ul className="profile-cards">
      <ProfileCard wide icon="folder" tone={2} label={lastPart(bot.folder.label)} body={bot.folder.label} hint={`在${files}中打开`} onClick={() => run(() => bots.openFolder(bot.id))} />
    </ul>
    <div className="bot-folder-acts">
      <button type="button" className="btn" onClick={() => run(change)}>更改</button>
      {bot.folder.custom && <button type="button" className="link-btn" onClick={() => run(() => bots.patch(bot.id, { folder: null }))}>恢复默认</button>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}

/** 模型：跟元或某一家；挑了一家再挑型号（「默认」跟这家在模型页的默认走）和档位。单选，点了就存。 */
export function BotModel({ bot, bots, brain }: { bot: BotView; bots: Bots; brain: BrainResponse }) {
  const [error, setError] = useState('');
  const s = botBrain(bot.brain, brain);
  const save = (next: BotBrain | null) => {
    setError('');
    void bots.patch(bot.id, { brain: next }).catch((e: unknown) => setError(said(e)));
  };
  // 勾着的再点不存；只有「跟元」例外：挑的那家连不上时它已经勾着，点它把旧的清掉。
  const row = (key: string, on: boolean, pick: () => void, label: string, avatar?: ReactNode, word?: string) =>
    <button key={key} type="button" role="radio" className="new-conv-agent" aria-checked={on} onClick={() => { if (!on || (key === 'yuan' && bot.brain)) pick(); }}>
      {avatar}
      <span className="new-conv-agent-name">{label}</span>
      {word && <span className="new-conv-agent-word">{word}</span>}
      {on && <Icon name="check" />}
    </button>;
  const { head, model, using, effort } = s;
  return <>
    <div className="new-conv-agents" role="radiogroup" aria-label={BOT_TITLES['bot-model']}>
      {row('yuan', head === null, () => save(null), '跟随元', <YuanAvatar state="idle" size="row" animated={false} />, s.yuan?.label)}
      {s.usable.map(b => row(b.id, b.id === head?.id, () => save(pickBrain(b.id)), b.label, <ProviderIcon icon={b.icon} name={b.label} />, b.down))}
    </div>
    {s.models.length > 1 && <div className="ws-group bot-model-group">
      <h3 className="ws-group-title">型号</h3>
      <div className="new-conv-agents" role="radiogroup" aria-label="型号">
        {row('', model === null, () => save(pickModel(s, null)), '默认', undefined, [s.fallback?.label, head?.pick?.effort].filter(Boolean).join(' · '))}
        {s.models.map(m => row(m.id, m.id === model?.id, () => save(pickModel(s, m)), m.label))}
      </div>
    </div>}
    {using && using.efforts.length > 0 && <div className="ws-group bot-model-group">
      <h3 className="ws-group-title">档位</h3>
      <div className="new-conv-agents" role="radiogroup" aria-label="档位">
        {using.efforts.map(e => row(e, e === effort, () => save(pickEffort(s, e)), e))}
      </div>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}
