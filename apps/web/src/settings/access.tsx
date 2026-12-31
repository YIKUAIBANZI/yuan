// 设置 → 权限：执行权限（三档挑一档，或者一项一项定）；能碰哪些文件夹；哪些仓库做完就自动推送；事先问我的规则。
import { useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import type { AccessCard, AccessLevel, AccessResponse, MachineInfo, PolicyEffect, PolicyResponse, PolicyUpdateRequest, RulesResponse } from '@yuan/shared';
import { droppedItems } from '../attach.tsx';
import { Icon } from '../icon.tsx';
import { useMachine } from '../machine.ts';
import { lastPart } from '../paths.ts';
import { Segmented } from '../segmented.tsx';
import { AddRow, Fold, Group, InlineEdit, Pick, Row, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

const POLICY = '/api/settings/policy';
const ACCESS = '/api/settings/access';
const RULES = '/api/settings/rules';
const ACCESS_ITEMS = { preset: '执行权限', custom: '自定义', 'tmp-delete': '临时目录允许直接删除', sandbox: '只能访问指定文件夹', rules: '规则' };
/** 搜得到的几条；这种电脑关不进沙盒，就没有那个开关。 */
export const accessItems = ({ can }: MachineInfo): Record<string, string> => Object.fromEntries(Object.entries(ACCESS_ITEMS).filter(([id]) => id !== 'sandbox' || can.sandbox));

export function AccessSection({ ctx, item }: { ctx: SettingsContext; item?: string }) {
  return <div className="set-groups">
    <Policy ctx={ctx} unfold={item === 'custom' || item === 'tmp-delete'} />
    <Folders ctx={ctx} />
    <Rules ctx={ctx} />
  </div>;
}

/** 平时只有三档，每档一句话说清；一项一项的开关收在「自定义」里。unfold：从搜索直接落到里面某一项，一来就摊开。 */
function Policy({ ctx, unfold }: { ctx: SettingsContext; unfold: boolean }) {
  const { data, failed, send } = useSettings<PolicyResponse>(ctx.read, POLICY, ctx.stamp);
  const { os } = useMachine();
  const [why, flash] = useFlash();
  const [open, setOpen] = useState(unfold);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const save = (body: PolicyUpdateRequest) => void send(POLICY, 'PUT', body).then(flash);
  const { policy } = data;
  const custom = policy.preset === 'custom';
  const effects = data.effects.map(e => [e.id, e.label] as const);
  return <div>
    <Group title={ACCESS_ITEMS.preset} className="policy" setting="preset">
      <div className="set-rows" role="radiogroup" aria-label={ACCESS_ITEMS.preset}>
        {data.presets.map(p => <Pick key={p.id} id={p.id} on={policy.preset === p.id} label={p.label} line={p.description} onPick={() => save({ preset: p.id })} />)}
      </div>
      {/* 和哪一档都对不上，勾就在这一行上。 */}
      <Fold setting="custom" label={ACCESS_ITEMS.custom} on={custom} open={open} onToggle={() => setOpen(!open)}
        line={custom ? data.effects.map(e => `${e.label} ${data.actions.filter(a => a.effect === e.id).length} 项`).join(' · ') : undefined} />
      {open && <ul className="set-rows policy-actions" aria-label="按操作类别设置">
        {data.actions.map(a => <li key={a.id} data-action={a.id} data-effect={a.effect}><Row label={a.label} line={a.description}>
          {a.locked ? <Locked>{data.effects.find(e => e.id === a.effect)?.label}</Locked>
            : <Segmented<PolicyEffect> label={a.label} options={effects} value={a.effect} onChange={effect => save({ action: a.id, effect })} />}
        </Row></li>)}
        <li><Row setting="tmp-delete" label={ACCESS_ITEMS['tmp-delete']} line={`${os === 'mac' ? '/tmp ' : '临时目录'}内的删除命令不需要确认`} htmlFor="policy-tmp-delete">
          <Switch id="policy-tmp-delete" on={policy.allow_tmp_delete} onToggle={() => save({ allow_tmp_delete: !policy.allow_tmp_delete })} />
        </Row></li>
      </ul>}
    </Group>
    <Why text={why} />
  </div>;
}

/** 改不了的一档：一把锁，一个词。 */
const Locked = ({ children }: { children: ReactNode }) => <span className="set-locked" title="不能修改"><Icon name="lock" />{children}</span>;

function Folders({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<AccessResponse>(ctx.read, ACCESS, ctx.stamp);
  const { can } = useMachine();
  const [over, setOver] = useState(false);
  const [adding, setAdding] = useState(false);
  const [why, flash] = useFlash();
  const add = async (run: () => Promise<string | null>) => { setAdding(true); flash(await run()); setAdding(false); };
  // 拖进来的是给这一组的文件夹，不是发给元的附件：不让看板的拖放接走。
  const hold = (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); };
  const drop = (event: DragEvent) => {
    hold(event); setOver(false);
    void droppedItems(event.dataTransfer).folders.then(([d]) => { if (d) void add(() => send(`${ACCESS}/drop`, 'POST', d)); });
  };
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const sandbox = can.sandbox && data.sandbox;
  const limit = <Row setting="sandbox" label={ACCESS_ITEMS.sandbox} htmlFor="access-sandbox">
    <Switch id="access-sandbox" on={data.sandbox} onToggle={() => void send(`${ACCESS}/sandbox`, 'PUT', { on: !data.sandbox }).then(flash)} />
  </Row>;
  const list = <>
    {data.cards.length > 0 && <ul className="set-rows">
      {data.cards.map(card => <Folder key={card.path} card={card}
        onLevel={level => void send(`${ACCESS}/level`, 'PUT', { path: card.path, level }).then(flash)}
        onRemove={() => void send(`${ACCESS}/remove`, 'POST', { path: card.path }).then(flash)} />)}
    </ul>}
    <button type="button" className="set-add" disabled={adding} onClick={() => void add(() => send(`${ACCESS}/pick`, 'POST'))}>
      <span className="set-add-mark">{adding ? <i className="spin-ring" aria-hidden="true" /> : <Icon name="plus" />}</span>{adding ? '添加中' : sandbox ? '添加文件夹' : '添加仓库'}
    </button>
  </>;
  // 限着的时候列的是能进的文件夹，和开关是一回事，放同一张卡；没限着时只剩仓库的自动推送，另起一组。
  return <div className="set-groups access" data-over={over ? '' : undefined}
    onDragEnter={e => { hold(e); setOver(true); }} onDragOver={hold}
    onDragLeave={e => { e.stopPropagation(); if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }} onDrop={drop}>
    {can.sandbox && <Group title="文件夹" className={sandbox ? 'folders' : ''}>{limit}{sandbox && list}</Group>}
    {!sandbox && <Group title="任务完成后自动推送" className="folders">{list}</Group>}
    <Why text={why} />
  </div>;
}

function Folder({ card, onLevel, onRemove }: { card: AccessCard; onLevel: (level: AccessLevel) => void; onRemove: () => void }) {
  const name = lastPart(card.label);
  const [only] = card.steps;
  return <li className="folder" data-path={card.path} data-level={card.level} data-kind={card.kind} data-missing={card.missing ? '' : undefined}>
    <span className="folder-icon"><Icon name="folder" /></span>
    <span className="folder-text">
      <span className="folder-name">{name}{card.missing && <span className="folder-warn">已不存在</span>}</span>
      <span className="folder-path mono" title={card.label}>{card.label}</span>
    </span>
    {!card.builtin && !card.locked && <button type="button" className="icon-btn set-remove" aria-label={`移除 ${name}`} title="移除" onClick={onRemove}><Icon name="close" /></button>}
    {card.locked ? <Locked>{card.steps.find(s => s.id === card.level)?.label}</Locked>
      : card.steps.length > 1 ? <Segmented<AccessLevel> label={`${name} 的权限`} options={card.steps.map(s => [s.id, s.label] as const)} value={card.level} onChange={onLevel} />
      : only && <Switch label={`${name} 自动推送`} on={card.level === only.id} onToggle={() => onLevel(card.level === only.id ? 'read' : only.id)} />}
  </li>;
}

/** 主人写的规则，元和工人动手前先问；底下那几条改不了的收成一行。 */
function Rules({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<RulesResponse>(ctx.read, RULES, ctx.stamp);
  const [open, setOpen] = useState(false);
  const [why, flash] = useFlash();
  const add = (text: string) => send(RULES, 'POST', { text }).then(why => { flash(why); return why; });
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  return <div>
    <Group title={ACCESS_ITEMS.rules} className="rules" setting="rules">
      <Fold label="安全底线" icon="lock" value={`${data.floor.length} 条`} open={open} onToggle={() => setOpen(!open)} />
      {open && <ul className="set-rows rules-floor">{data.floor.map(r => <li key={r.id} className="rule" data-floor=""><span className="rule-mark"><i className="rule-dot" aria-hidden="true" /></span><span className="rule-text">{r.text}</span></li>)}</ul>}
      {data.rules.length > 0 && <ul className="set-rows">
        {data.rules.map(r => <li key={r.id} className="rule" data-rule={r.id}>
          <span className="rule-mark"><i className="rule-dot" aria-hidden="true" /></span>
          {/* 清空就是删。 */}
          <InlineEdit key={r.text} className="rule-text" label="规则" value={r.text} onSave={text => void (text ? send(`${RULES}/${r.id}`, 'PUT', { text }) : send(`${RULES}/${r.id}`, 'DELETE')).then(flash)} />
          <button type="button" className="icon-btn set-remove" aria-label="移除这条规则" title="移除" onClick={() => void send(`${RULES}/${r.id}`, 'DELETE').then(flash)}><Icon name="close" /></button>
        </li>)}
      </ul>}
      <AddRow label="添加规则" hint={data.hint} onAdd={add} />
    </Group>
    <Why text={why} />
  </div>;
}
