// 设置 → 通用 → 怎么称呼你：移开或回车就存，清空是不再称呼。
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { OwnerResponse } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { Row, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

const API = '/api/settings/owner';
export const OWNER_LABEL = '你的称呼';

export function OwnerRow({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<OwnerResponse>(ctx.read, API, ctx.stamp);
  // null 是没在改，显示存着的那个。没存上时留着他打的字，再移开一次就重试。
  const [draft, setDraft] = useState<string | null>(null);
  const [error, flash] = useFlash();
  const commit = async () => {
    if (draft === null) return;
    const name = draft.trim();
    const why = name === data?.name ? null : await send(API, 'PUT', { name });
    flash(why);
    if (why === null) setDraft(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (imeKey(e)) return;
    const box = e.currentTarget;
    if (e.key === 'Enter') { e.preventDefault(); box.blur(); }
    // Esc 只还原这一格，不顺手关掉整张卡。
    if (e.key === 'Escape') { e.preventDefault(); setDraft(null); requestAnimationFrame(() => box.blur()); }
  };
  return <>
    <Row setting="owner" label={OWNER_LABEL} htmlFor="owner-name">
      <input id="owner-name" className="field row-field" placeholder={failed ? '读取失败' : '未设置'} autoComplete="off" maxLength={20} value={draft ?? data?.name ?? ''}
        onChange={e => setDraft(e.target.value)} onBlur={() => void commit()} onKeyDown={onKeyDown} />
    </Row>
    <Why text={error} />
  </>;
}
