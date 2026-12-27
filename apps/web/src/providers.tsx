// 设置 → 模型 → 提供方：一行一家，右边开关停用；点行进它自己的页。最后一行进「添加提供方」。
import { useState } from 'react';
import type { BrainId, BrainResponse, BrainView } from '@yuan/shared';
import type { Brain } from './brain.tsx';
import { Icon } from './icon.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { useNow } from './schedules-pane.tsx';
import { Switch, Why } from './settings/parts.tsx';

type Part = { text: string; tone?: 'warn' | 'via' };

/** 一家现在的样子，几段用「 · 」连起来。用不了、倒下的只说原因。 */
export function statusParts(b: BrainView): Part[] {
  if (b.unavailable) return [{ text: b.unavailable.reason, tone: 'warn' }];
  if (b.down) return [{ text: b.down, tone: 'warn' }];
  if (b.off) return [{ text: '停用' }];
  const pick = b.models.find(m => m.id === b.pick?.model);
  const model = pick && [pick.label, b.pick?.effort].filter(Boolean).join(' · ');
  const parts: (Part | undefined)[] = b.kind === 'api'
    ? [model ? { text: model } : undefined, { text: 'API', tone: 'via' }]
    : [{ text: '已登录' }, b.account?.plan ? { text: b.account.plan } : undefined, model ? { text: model } : undefined, b.connection ? { text: b.connection.label, tone: 'via' } : undefined];
  return parts.filter((p): p is Part => !!p);
}

/** 状态那几段；警示的、连接方式各带自己的 class（模型页的测试按它们找）。 */
export function Status({ view }: { view: BrainView }) {
  return <>{statusParts(view).map((p, i) => <span key={i}>
    {i > 0 && ' · '}
    <span className={p.tone === 'warn' ? 'brain-warn' : p.tone === 'via' ? 'brain-via' : undefined}>{p.text}</span>
  </span>)}</>;
}

/** 多久前问的：一分钟内是刚刚。 */
function ago(at: string, now: number): string {
  const min = Math.floor((now - Date.parse(at)) / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

export function ProvidersGroup({ brain, data, onModel }: { brain: Brain; data: BrainResponse; onModel: (page: string) => void }) {
  const now = useNow();
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<BrainId | null>(null);
  const [failed, setFailed] = useState<{ id: BrainId; why: string } | null>(null);
  const more = data.found.filter(a => a.via).length;
  const check = () => { setChecking(true); void brain.detect().finally(() => setChecking(false)); };
  const toggle = async (b: BrainView) => {
    setBusy(b.id); setFailed(null);
    const why = await brain.enable(b.id, !!b.off);
    setBusy(null);
    if (why !== null) setFailed({ id: b.id, why });
  };
  return <section className="ws-group prov" aria-label="提供方">
    <div className="label-row prov-head">
      <h3 className="ws-group-title">提供方</h3>
      <button type="button" className="icon-btn prov-head-btn" aria-label="添加提供方" title="添加提供方" onClick={() => onModel('add')}><Icon name="plus" /></button>
      <span className="prov-checked"><time dateTime={data.checked_at}>{ago(data.checked_at, now)}</time>检查</span>
      <button type="button" className="icon-btn prov-head-btn" aria-label="重新检查" title="重新检查" data-busy={checking ? '' : undefined} disabled={checking} onClick={check}><Icon name="refresh" /></button>
    </div>
    <ol className="prov-card">
      {data.order.map(id => {
        const b = data.brains.find(x => x.id === id);
        return b && <li key={id} className="brain-row prov-row" data-brain={id} data-transport={b.connection?.transport} data-off={b.off ? '' : undefined}>
          <div className="prov-line">
            <button type="button" className="prov-main" data-page={`model-${id}`} aria-label={`${b.label} 的设置`} onClick={() => onModel(id)}>
              <ProviderIcon icon={b.icon} name={b.label} />
              <span className="prov-text">
                <span className="prov-name"><span className="brain-name">{b.label}</span>{b.version && <span className="prov-version">{b.version}</span>}</span>
                <span className="prov-status"><Status view={b} /></span>
              </span>
            </button>
            <Switch on={!b.off} label={`启用 ${b.label}`} disabled={busy === id} onToggle={() => void toggle(b)} />
          </div>
          {failed?.id === id && <Why text={failed.why} />}
        </li>;
      })}
      <li className="prov-row">
        <button type="button" className="set-add prov-add" data-page="model-add" onClick={() => onModel('add')}>
          <span className="set-add-mark"><Icon name="plus" /></span>添加提供方
          {more > 0 && <span className="prov-more">本机还有 {more} 家</span>}
        </button>
      </li>
    </ol>
  </section>;
}
