// 设置 → 运行：元现在活着没有（账本写得进、心跳在跳），手上有几个工人在跑；这台 Mac 开机自启、干活时不休眠、插电时不休眠；是哪一版。
import { useEffect, useState } from 'react';
import type { HealthResponse, MacResponse, UpdateResponse } from '@yuan/shared';
import { formatThreadTime } from '../thread-state.ts';
import { Group, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

const MAC = '/api/settings/mac';
// 和 core 的心跳同拍。
const POLL_MS = 15000;
export const RUNTIME_ITEMS = { autostart: '开机时自动启动', awake: '执行任务时防止休眠', 'awake-plugged': '接通电源时防止休眠', version: '版本' };

export function RuntimeSection({ ctx }: { ctx: SettingsContext }) {
  return <div className="set-groups">
    <Health ctx={ctx} />
    <Mac ctx={ctx} />
    <Version ctx={ctx} />
  </div>;
}

function Health({ ctx }: { ctx: SettingsContext }) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  // 不健康时 core 回 503，身上照样是这份 JSON。
  useEffect(() => {
    let live = true;
    const pull = () => void ctx.read('/api/health').then(async r => { if (r.status !== 200 && r.status !== 503) return; const body = await r.json() as HealthResponse; if (live) setHealth(body); });
    pull();
    const timer = window.setInterval(pull, POLL_MS);
    return () => { live = false; window.clearInterval(timer); };
  }, [ctx.read, ctx.stamp]);
  if (!health) return null;
  const word = health.healthy ? '运行中' : !health.db_writable ? '数据库无法写入' : '后台无响应';
  return <Group label="元" className="health">
    <div className="set-row health-row" data-healthy={health.healthy ? '' : undefined}>
      <i className="set-dot" data-tone={health.healthy ? 'ok' : 'warn'} aria-hidden="true" />
      <span className="set-row-label">{word}</span>
      {health.running_workers > 0 && <span className="set-row-value">{health.running_workers} 个工人运行中</span>}
      {health.last_model_call && <span className="set-row-meta" title="上次调模型">{health.last_model_call.model} · <time dateTime={health.last_model_call.at}>{formatThreadTime(health.last_model_call.at)}</time></span>}
    </div>
  </Group>;
}

function Mac({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<MacResponse>(ctx.read, MAC, ctx.stamp);
  const [why, flash] = useFlash();
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  return <Group title="本机">
    <div className="set-row" data-setting="autostart">
      <label className="set-row-label" htmlFor="mac-autostart">{RUNTIME_ITEMS.autostart}</label>
      <Switch id="mac-autostart" on={data.autostart} onToggle={() => void send(MAC, 'PUT', { autostart: !data.autostart }).then(flash)} />
    </div>
    <div className="set-row" data-setting="awake">
      <label className="set-row-label" htmlFor="mac-awake">{RUNTIME_ITEMS.awake}</label>
      {data.keep_awake.awake && <span className="set-row-value">生效中</span>}
      <Switch id="mac-awake" on={data.keep_awake.on} onToggle={() => void send(MAC, 'PUT', { keep_awake: !data.keep_awake.on }).then(flash)} />
    </div>
    <div className="set-row" data-setting="awake-plugged">
      <label className="set-row-label" htmlFor="mac-awake-plugged">{RUNTIME_ITEMS['awake-plugged']}</label>
      <Switch id="mac-awake-plugged" on={data.awake_plugged} onToggle={() => void send(MAC, 'PUT', { awake_plugged: !data.awake_plugged }).then(flash)} />
    </div>
    <Why text={why} />
  </Group>;
}

function Version({ ctx }: { ctx: SettingsContext }) {
  const { data } = useSettings<UpdateResponse>(ctx.read, '/api/settings/update', ctx.stamp);
  if (!data) return null;
  return <Group label={RUNTIME_ITEMS.version}>
    <div className="set-row" data-setting="version">
      <span className="set-row-label">{RUNTIME_ITEMS.version}</span>
      <span className="set-row-value">{data.current}</span>
      {data.url && <a className="btn btn-soft" href={data.url} target="_blank" rel="noopener noreferrer">下载 {data.latest}</a>}
    </div>
  </Group>;
}
