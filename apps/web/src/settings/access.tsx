// 设置 → 权限：执行权限（预设档位 + 动作类别三态 + /tmp 豁免）；元能碰哪些文件夹（每行一条阶梯）；哪些事先问我。
import { useState } from 'react';
import type { DragEvent } from 'react';
import type { AccessCard, AccessLevel, AccessResponse, PolicyEffect, PolicyPreset, PolicyResponse, PolicyUpdateRequest, RulesResponse } from '@yuan/shared';
import { droppedItems } from '../attach.tsx';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { AddRow, Group, InlineEdit, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

const POLICY = '/api/settings/policy';
const ACCESS = '/api/settings/access';
const RULES = '/api/settings/rules';
const CUSTOM = '自定义';
export const ACCESS_ITEMS = { preset: '权限档位', custom: CUSTOM, 'tmp-delete': '临时目录允许直接删除', folders: '可访问的文件夹', sandbox: '沙盒', rules: '受限操作' };

export function AccessSection({ ctx, item }: { ctx: SettingsContext; item?: string }) {
  return <div className="set-groups">
    <Policy ctx={ctx} unfold={item === 'custom' || item === 'tmp-delete'} />
    <Folders ctx={ctx} />
    <Rules ctx={ctx} />
  </div>;
}

/** 平时只看得见档位和它一句话的意思；一项一项的开关收在「自定义」里。unfold：从搜索直接落到里面某一项，一来就摊开。 */
function Policy({ ctx, unfold }: { ctx: SettingsContext; unfold: boolean }) {
  const { data, failed, send } = useSettings<PolicyResponse>(ctx.read, POLICY, ctx.stamp);
  const [why, flash] = useFlash();
  const [open, setOpen] = useState(unfold);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const save = (body: PolicyUpdateRequest) => void send(POLICY, 'PUT', body).then(flash);
  const { policy } = data;
  // 和哪一档都对不上时多出一格「自定义」亮着；点它就是摊开下面那些开关。
  const presetOptions: (readonly [PolicyPreset, string])[] = [...data.presets.map(p => [p.id, p.label] as const), ...policy.preset === 'custom' ? [['custom', CUSTOM] as const] : []];
  const effectOptions = data.effects.map(e => [e.id, e.label] as const);
  const meaning = data.presets.find(p => p.id === policy.preset)?.description
    ?? data.effects.map(e => `${e.label} ${data.actions.filter(a => a.effect === e.id).length} 项`).join(' · ');
  return <Group title="执行权限" className="policy">
    <div className="set-row policy-head-row" data-setting="preset">
      <div className="policy-text">
        <span className="policy-name">{ACCESS_ITEMS.preset}</span>
        <span className="policy-desc">{meaning}</span>
      </div>
      <Segmented<PolicyPreset> label={ACCESS_ITEMS.preset} options={presetOptions} value={policy.preset}
        onChange={preset => { if (preset === 'custom') setOpen(true); else save({ preset }); }} />
    </div>
    <button type="button" className="set-row policy-more" aria-expanded={open} aria-controls="policy-actions" data-setting="custom" onClick={() => setOpen(on => !on)}>
      <span className="policy-name">{CUSTOM}</span>
      <span className="skill-chev"><Icon name="chevron" /></span>
    </button>
    {open && <ul id="policy-actions" className="set-rows policy-actions" aria-label="按动作类别分配权限">
      {data.actions.map(item => <li key={item.id} className="policy-row" data-action={item.id} data-effect={item.effect} data-locked={item.locked ? '' : undefined}>
        <div className="policy-text">
          <span className="policy-name">{item.label}</span>
          <span className="policy-desc">{item.description}</span>
        </div>
        {item.locked
          ? <span className="policy-locked" title="安全底线，不能放宽"><Icon name="lock" /><span>禁止</span></span>
          : <Segmented<PolicyEffect> label={item.label} options={effectOptions} value={item.effect}
              onChange={effect => save({ action: item.id, effect })} />}
      </li>)}
      <li className="policy-row" data-setting="tmp-delete">
        <div className="policy-text">
          <label className="policy-name" htmlFor="policy-tmp-delete">{ACCESS_ITEMS['tmp-delete']}</label>
          <span className="policy-desc">/tmp 内的删文件命令不触发确认</span>
        </div>
        <Switch id="policy-tmp-delete" on={policy.allow_tmp_delete} onToggle={() => save({ allow_tmp_delete: !policy.allow_tmp_delete })} />
      </li>
    </ul>}
    <Why text={why} />
  </Group>;
}

function Folders({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<AccessResponse>(ctx.read, ACCESS, ctx.stamp);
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
  return <section className="set-group access" aria-label={ACCESS_ITEMS.folders} data-setting="folders" data-over={over ? '' : undefined}
    onDragEnter={e => { hold(e); setOver(true); }} onDragOver={hold}
    onDragLeave={e => { e.stopPropagation(); if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }} onDrop={drop}>
    <div className="set-group-head"><h3 className="set-group-title">{ACCESS_ITEMS.folders}</h3></div>
    <div className="set-card">
      <div className="set-row" data-setting="sandbox">
        <label className="set-row-label" htmlFor="access-sandbox">{ACCESS_ITEMS.sandbox}</label>
        <Switch id="access-sandbox" on={data.sandbox} onToggle={() => void send(`${ACCESS}/sandbox`, 'PUT', { on: !data.sandbox }).then(flash)} />
      </div>
      <ul className="set-rows folders" aria-label="可访问的文件夹">
        {data.cards.map(card => <Folder key={card.path} card={card}
          onLevel={level => void send(`${ACCESS}/level`, 'PUT', { path: card.path, level }).then(flash)}
          onRemove={() => void send(`${ACCESS}/remove`, 'POST', { path: card.path }).then(flash)} />)}
      </ul>
      <button type="button" className="set-add" disabled={adding} onClick={() => void add(() => send(`${ACCESS}/pick`, 'POST'))}>
        <span className="set-add-mark">{adding ? <i className="pulse-ring" aria-hidden="true" /> : <Icon name="plus" />}</span>{adding ? '添加中' : '添加文件夹'}
      </button>
    </div>
    <Why text={why} />
  </section>;
}

function Folder({ card, onLevel, onRemove }: { card: AccessCard; onLevel: (level: AccessLevel) => void; onRemove: () => void }) {
  const at = card.steps.findIndex(s => s.id === card.level);
  const name = card.label.split('/').filter(Boolean).at(-1) ?? card.label;
  return <li className="folder" data-path={card.path} data-level={card.level} data-kind={card.kind} data-missing={card.missing ? '' : undefined}>
    <span className="folder-icon"><Icon name="folder" /></span>
    <span className="folder-text">
      <span className="folder-name">{name}{card.missing && <span className="folder-warn">已不存在</span>}</span>
      <span className="folder-path mono" title={card.label}>{card.label}</span>
    </span>
    <span className="ladder" role={card.locked ? undefined : 'radiogroup'} aria-label={`${name} 的权限`}>
      {card.steps.map((step, i) => card.locked
        ? <span key={step.id} className="rung" data-on={i <= at ? '' : undefined}>{step.label}</span>
        // 再点亮着的最低一格就退回只读。
        : <button key={step.id} type="button" className="rung" role="radio" aria-checked={i === at} data-on={i <= at ? '' : undefined} data-step={step.id}
          onClick={() => { if (i !== at) onLevel(step.id); else if (i === 0 && step.id !== 'read') onLevel('read'); }}>{step.label}</button>)}
    </span>
    {card.builtin || card.locked ? <span className="folder-lock" title="拿不掉"><Icon name="lock" /></span>
      : <button type="button" className="icon-btn set-remove" aria-label={`移除 ${name}`} title="移除" onClick={onRemove}><Icon name="close" /></button>}
  </li>;
}

function Rules({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<RulesResponse>(ctx.read, RULES, ctx.stamp);
  const [why, flash] = useFlash();
  const add = (text: string) => send(RULES, 'POST', { text }).then(why => { flash(why); return why; });
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  return <Group title={ACCESS_ITEMS.rules} className="rules" setting="rules">
    <ul className="set-rows">
      {data.floor.map(r => <li key={r.id} className="rule" data-floor=""><span className="rule-mark"><Icon name="lock" /></span><span className="rule-text">{r.text}</span></li>)}
      {data.rules.map(r => <li key={r.id} className="rule" data-rule={r.id}>
        <span className="rule-mark"><i className="rule-dot" aria-hidden="true" /></span>
        {/* 清空就是删。 */}
        <InlineEdit key={r.text} className="rule-text" label="规则" value={r.text} onSave={text => void (text ? send(`${RULES}/${r.id}`, 'PUT', { text }) : send(`${RULES}/${r.id}`, 'DELETE')).then(flash)} />
        <button type="button" className="icon-btn set-remove" aria-label="移除这条规则" title="移除" onClick={() => void send(`${RULES}/${r.id}`, 'DELETE').then(flash)}><Icon name="close" /></button>
      </li>)}
    </ul>
    <AddRow label="添加规则" hint={data.hint} onAdd={add} />
    <Why text={why} />
  </Group>;
}
