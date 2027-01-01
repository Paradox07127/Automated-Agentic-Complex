import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { watchedName, type WatchState, type WatchWindow } from '../../../../../protocol/ui-bridge/desktop.mts';
import { getBridge, type DesktopState } from '../../../bridge';
import { AgentdCallError, startWatch, stopWatch } from '../../../bridge/agentd';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Select, SRow } from '../../../ui';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';

/** Why the last one ended, where the user did not end it here. */
const ENDS = ['window_gone', 'locked', 'quiet', 'hidden', 'character_switch'] as const;
const LIST_MS = 2000;
const NONE: WatchState = { watch: null, ended: null };
/** Characters of a title in the list, which is as wide as its longest name. */
const TITLE_MAX = 32;
function optionOf(w: WatchWindow) {
  const value = keyOf(w), chars = [...(w.title ?? '')];
  if (chars.length === 0) return { value, label: w.app };
  const full = `${w.app} · ${w.title}`;
  return chars.length > TITLE_MAX ? { value, label: `${w.app} · ${chars.slice(0, TITLE_MAX).join('')}…`, title: full } : { value, label: full };
}

/** The system gives a closed window's number to another program's. */
const keyOf = (w: WatchWindow) => `${w.pid}:${w.window_id}`;

/** The system lists the front window first; in an open list each keeps its place, or it would move under the highlight. */
function inPlace(before: unknown, now: unknown): unknown {
  const at = new Map((before as WatchWindow[] | undefined)?.map((w, i) => [keyOf(w), i]));
  const placeOf = (w: WatchWindow) => at.get(keyOf(w)) ?? at.size;
  return (now as WatchWindow[]).toSorted((a, b) => placeOf(a) - placeOf(b));
}

/** 一起看: the window to pick, and the key that starts and ends it. */
export function WatchRow() {
  const { t } = useTranslation(['settingsGroups', 'settings', 'plugins', 'surfaces']);
  const { agentdOff } = useSettings();
  const running = usePlugins().watch_together;
  const [desk, setDesk] = useState<DesktopState | null>(null);
  useEffect(() => getBridge().desktop.onState(setDesk), []);
  const open = useRef(false);
  const [picked, setPicked] = useState('');
  const { watch, ended } = desk?.watch ?? NONE;
  const off = agentdOff ? t('shared.agentdOff') : !running ? t('settings:featureBoard.settingsOff')
    : desk?.hidden ? t('watch.why.hidden') : desk?.quiet ? t('watch.why.quiet') : null;
  const list = useQuery({ queryKey: ['settings', 'watch-windows'], queryFn: () => getBridge().app.watchWindows(), enabled: desk !== null && off === null && !watch, refetchInterval: LIST_MS, gcTime: 0, structuralSharing: (before, now) => (open.current ? inPlace(before, now) : now) });
  const start = useMutation({ mutationFn: startWatch, onSuccess: () => setPicked('') });
  const stop = useMutation({ mutationFn: stopWatch, onMutate: () => start.reset() });
  // What failed here says nothing about a watch begun or ended elsewhere since.
  useEffect(() => {
    start.reset();
    stop.reset();
  }, [watch?.id, ended, desk?.hidden, desk?.quiet]);
  const windows = watch ? [watch.window] : list.data ?? [];
  const chosen = windows.find((w) => keyOf(w) === picked);
  const why = ENDS.find((e) => e === ended);
  const code = start.error instanceof AgentdCallError ? start.error.code : null;
  const failed = code === 'hidden' || code === 'quiet' ? t(`watch.why.${code}`) : start.error || stop.error ? failure(start.error ?? stop.error).text : null;
  const hindered = watch?.sees === 'pictures' ? null : watch?.sees;
  const status = failed ?? (watch ? t(watch.paused ? 'watch.paused' : hindered ? `watch.sees.${hindered}` : 'watch.now', { window: watchedName(watch.window) }) : off ?? t(why ? `watch.ended.${why}` : 'watch.idle'));
  return (
    <>
      <SetRow
        id="watchWindow"
        title={labelOf('watchWindow')}
        desc={list.error ? failure(list.error).text : t(list.data?.length === 0 && !watch ? 'watch.empty' : 'watch.desc')}
        {...(list.error && { descTone: 'bad' as const })}
        keepDesc
        indent
        control={
          <Select
            label={labelOf('watchWindow')}
            value={watch ? keyOf(watch.window) : chosen ? picked : ''}
            options={[...(watch ? [] : [{ value: '', label: t('watch.pick') }]), ...windows.map(optionOf)]}
            disabled={off !== null || watch !== null}
            disabledReason={off ?? t('watch.stopFirst')}
            onChange={setPicked}
            onOpen={(now) => (open.current = now)}
          />
        }
      />
      <SRow
        data-keep-description
        id="watch-session"
        indent
        title={t('plugins:watch_together')}
        desc={status}
        descTone={failed ? 'bad' : watch && !watch.paused ? (hindered ? 'attention' : 'ok') : undefined}
        control={watch
          ? <Btn loading={stop.isPending} onClick={() => stop.mutate()}>{t('surfaces:ring.stopWatch')}</Btn>
          : <Btn loading={start.isPending} disabled={off !== null || !chosen} disabledReason={off ?? t('watch.pick')} onClick={() => (stop.reset(), chosen && start.mutate(chosen))}>{t('watch.start')}</Btn>}
      />
    </>
  );
}
