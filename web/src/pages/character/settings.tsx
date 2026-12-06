// 行为 and 画面 rows: config.json through settings.read / settings.save, controls and options from settings.schema.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { getBridge, type SettingValue } from '../../bridge';
import { saveRefused } from '../../bridge/settings';
import type { ToastOptions } from '../../shell/toast';
import { Select, Slider, Switch } from '../../ui';
import { GameSeg } from '../../ui/game';
import { loadNative, type Native, type SchemaRow } from '../settings/native';

const KEY = ['character', 'settings'];

/** Why settings.read failed, for the 读取设置失败 bars. */
export const readFail = (e: unknown): string => {
  const code = (e as { code?: string } | null)?.code;
  return code === 'config_unreadable' ? '无法读取 config.json' : code === 'not_implemented' ? '当前版本暂不支持' : '应用设置服务无响应';
};

export function useCharSettings(enabled = true) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: KEY, queryFn: () => loadNative(getBridge()), enabled });
  const list = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled });
  // A menu changed config.json (e.g. 自由活动 flips beh.stay): read it again.
  useEffect(() => getBridge().settings.onChange(() => void qc.invalidateQueries({ queryKey: KEY })), [qc]);
  /** After a save: the written values become the read. */
  const merge = (changes: Record<string, SettingValue>) => qc.setQueryData<Native>(KEY, (n) => n && { ...n, saved: { ...n.saved, ...changes } });
  // 展示台 only for a character whose package has showcase data.
  const stage = list.data?.find((c) => c.active)?.stage === true;
  const data = q.data && !stage && q.data.rows['scn.mode'] ? { ...q.data, rows: omit(q.data.rows, 'scn.mode') } : q.data;
  return { q: { ...q, data }, merge };
}

function omit<T>(rows: Record<string, T>, id: string): Record<string, T> {
  const { [id]: _, ...rest } = rows;
  return rest;
}

const RESTART: Record<string, string> = { none: '立即生效', avatar: '正在重载角色进程', backend: '重启后台服务后生效' };

/** settings.save and one toast from its receipt: `ok · what happened`, or `fail：the shell's reason`. */
export async function saveSettings(
  changes: Record<string, SettingValue>,
  text: { ok: string; fail: string },
  rows: Record<string, SchemaRow>,
  toast: (message: string, opts?: ToastOptions) => void,
): Promise<boolean> {
  let res;
  try {
    res = await getBridge().settings.save(changes);
  } catch {
    toast(`${text.fail}：应用设置服务无响应`, { severity: 'danger', persistent: true });
    return false;
  }
  if (res.error) {
    toast(`${text.fail}：${saveRefused(res.error)}`, { severity: 'danger', persistent: true });
    return false;
  }
  toast(`${text.ok} │ ${RESTART[res.restart] ?? RESTART.none}`);
  if (res.notApplied.length) toast(`${res.notApplied.map((id) => `「${rows[id]?.label ?? id}」`).join('')}须重启 Agentic Complex 后生效`, { severity: 'warning', persistent: true });
  return true;
}

const UNIT: Record<string, string> = { percent: '%', degrees: '°', days: '天' };
const SEND_GAP_MS = 1000 / 30;
/** How long keyboard and wheel steps on a row that reloads her wait for the next one before they are sent. */
const HOLD_MS = 400;

interface SettingSliderProps {
  row: SchemaRow;
  value: SettingValue | undefined;
  disabled: boolean;
  /** An option row drawn as a slider: it snaps to the options and sends the option's value. */
  options?: { format?: 'percent' };
  /** `quiet`: a value sent while the pointer still drags the slider. Resolves false when the save failed. */
  onChange: (v: SettingValue, quiet: boolean) => Promise<boolean>;
}

/** Slider row, a slider and its typed number: a `percent` value reads ×100. While dragging it sends at most 30 changes a second, then the released value once more without `quiet`.
 *  A row that reloads her (`restart: 'avatar'`) sends only the released value, and keyboard steps on keyup or after a pause. */
function SettingSlider({ row, value, disabled, options, onChange }: SettingSliderProps) {
  const format = options ? options.format : row.format;
  const k = format === 'percent' ? 100 : 1;
  const shown = (v: number) => Number((v * k).toFixed(6));
  const stops = options ? (row.options ?? []).map((o) => ({ at: shown(Number(o.value)), value: o.value })).sort((a, b) => a.at - b.at) : null;
  const near = (v: number) => stops!.reduce((best, s) => (Math.abs(s.at - v) < Math.abs(best.at - v) ? s : best));
  const hold = row.restart === 'avatar';
  const stored = shown(Number(value ?? row.default));
  // The dragged value until the saved one catches up with it.
  const [live, setLive] = useState<number | null>(null);
  if (live !== null && live === stored) setLive(null);
  const sent = useRef(-Infinity);
  const queued = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(onChange);
  latest.current = onChange;
  // A pointer drag in progress: its window listeners and its last value.
  const drag = useRef<{ off: AbortController; last: number | null } | null>(null);
  // The value sent last: when its save fails the slider shows the stored value again, unless it moved on since.
  const asked = useRef<number | null>(null);
  const send = (v: number) => {
    sent.current = Date.now();
    asked.current = v;
    void latest.current(stops ? near(v).value : Number((v / k).toFixed(6)), drag.current !== null).then((ok) => {
      if (!ok && asked.current === v) setLive((l) => (l === v ? null : l));
    });
  };
  const flush = () => {
    timer.current = undefined;
    if (queued.current !== null) send(queued.current);
    queued.current = null;
  };
  const release = () => {
    const d = drag.current;
    if (!d) return;
    d.off.abort();
    drag.current = null;
    clearTimeout(timer.current);
    if (d.last !== null) queued.current = d.last;
    flush();
  };
  useEffect(() => () => {
    clearTimeout(timer.current);
    release();
    flush();
  }, []);
  const press = (e: PointerEvent) => {
    if ((e.target as HTMLInputElement).type !== 'range' || drag.current) return;
    const off = new AbortController();
    drag.current = { off, last: null };
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, release, { signal: off.signal });
  };
  const change = (to: number) => {
    const v = stops ? near(to).at : to;
    setLive(v);
    if (drag.current) drag.current.last = v;
    if (hold) {
      if (drag.current) return;
      queued.current = v;
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, HOLD_MS);
      return;
    }
    const wait = sent.current + SEND_GAP_MS - Date.now();
    if (wait <= 0 && timer.current === undefined) return send(v);
    queued.current = v;
    timer.current ??= setTimeout(flush, Math.max(0, wait));
  };
  const keyUp = () => {
    if (!hold || timer.current === undefined) return;
    clearTimeout(timer.current);
    flush();
  };
  return (
    <div style={{ display: 'contents' }} onPointerDown={press} onKeyUp={keyUp}>
      <Slider
        label={row.label}
        min={stops ? stops[0]!.at : shown(row.min ?? 0)}
        max={stops ? stops.at(-1)!.at : shown(row.max ?? 1)}
        step={stops ? Math.min(...stops.slice(1).map((s, i) => s.at - stops[i]!.at)) : shown(row.step ?? 0.01)}
        value={live ?? stored}
        defaultValue={shown(Number(row.default))}
        unit={UNIT[format ?? '']}
        disabled={disabled}
        onChange={change}
      />
    </div>
  );
}

/** 行为 and 画面 rows, with the settings page's controls: 开 | 关 for a toggle row, a slider for a slider row or for an option row given
 *  `slider`, segments for up to three options, else a dropdown. Sends the option value, never the label. */
export function gameControl(
  row: SchemaRow,
  value: SettingValue | undefined,
  disabled: boolean,
  onChange: (v: SettingValue, quiet?: boolean) => Promise<boolean>,
  slider?: { format?: 'percent' },
): ReactNode {
  if (row.kind === 'toggle')
    return <Switch label={row.label} checked={value === true} disabled={disabled} onChange={onChange} />;
  if (row.kind === 'slider' || slider) return <SettingSlider row={row} value={value} disabled={disabled} {...(slider ? { options: slider } : {})} onChange={onChange} />;
  const options = row.options ?? [];
  if (options.length <= 3)
    return <GameSeg variant="setting" label={row.label} value={String(value)} options={options} disabled={disabled} onChange={onChange} />;
  return <Select label={row.label} value={String(value)} options={options} disabled={disabled} onChange={onChange} />;
}

/** The text of a value: an option's label, 开 / 关, or a slider reading with its unit. */
export function valueText(row: SchemaRow, v: SettingValue | undefined): string {
  if (row.kind === 'toggle') return v === true ? '开' : '关';
  if (row.kind === 'slider') return `${Number((Number(v) * (row.format === 'percent' ? 100 : 1)).toFixed(6))}${UNIT[row.format ?? ''] ?? ''}`;
  return row.options?.find((o) => o.value === String(v))?.label ?? String(v);
}
