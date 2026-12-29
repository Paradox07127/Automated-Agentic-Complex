import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type CharacterEntry, type MmdEntry } from '../../bridge';
import type { PreviewPosition } from '../../bridge/motionOverrides';
import { keyText } from '../../bridge/platformText';
import { useRoster } from '../../data/roster';
import { useNative } from '../../data/settings';
import type { CharacterProfile } from '../../domain';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { navigate } from '../../shell/nav';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, IconBtn, InfoTip, Menu, Pill, ReadIssue, SearchField } from '../../ui';
import { FootBar, GameSeg, LoadBar, PowerState } from '../../ui/game';
import { usePageParams } from '../../shell/feedback';
import { HeadStrip } from '../character/HeadStrip';
import opStyles from '../character/Operator.module.css';
import { useSceneReport, type SceneReport } from '../character/operatorScene';
import { Panel } from '../character/Panel';
import { Rail } from '../character/Rail';
import { goTo } from '../character/Side';
import { useInspect } from '../character/useInspect';
import type { SwitchState } from '../character/useSwitch';
import { useSettingsModel } from '../settings/model';
import { SettingsOverlays } from '../settings/SettingsOverlays';
import { motionImportReason, PLAY_REFUSED, playRefusedSeverity, playStopped } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { ONCE, PlayBar } from '../../features/character/PlayBar';
import { useActionTransport } from '../../features/character/Transport';
import { currentOf, RUNTIME_DOWN, useHostCharacter, useMmdBakes } from '../../features/character/useHostCharacter';
import { importStageLabel, useImportState } from '../../features/character/useImportState';
import { useLivePreview } from '../../features/character/usePreview';
import { ImportDialog } from './ImportDialog';
import { DanceLyrics } from '../../features/character/DanceLyrics';
import { Inspector } from './Inspector';
import { found, Library, notPlayable } from './Library';
import { MediaDialog } from './MediaDialog';
import { Setlist } from './Setlist';
import { Status, type StatusLine } from './Status';
import { Timeline } from './Timeline';
import { useMmdImport } from './useMmdImport';
import { useSound } from './useSound';
import { useSetlist } from './useSetlist';
import styles from './Page.module.css';

const NO_ROSTER: CharacterEntry[] = [];

export interface MmdShell {
  /** The head a switch runs to; '' locks every head (a switch from the tray). */
  pending: string | null;
  onPick: (c: CharacterProfile) => void;
  onImport: () => void;
  sw: SwitchState;
  onRetry: () => void;
  onDismiss: () => void;
  onScene?: (s: SceneReport) => void;
}

export function MmdPage({ shell }: { shell: MmdShell }) {
  const { t } = useTranslation(['mmd', 'common', 'features', 'plugins']);
  const qc = useQueryClient();
  const bridge = getBridge();
  const params = usePageParams();
  const host = useHostCharacter();
  // Off, the page reads nothing of dances: no library, bakes or scan of a drop.
  const dance = usePlugins().dance;
  const bakes = useMmdBakes(dance);
  const rosterQ = useRoster();
  const noCatalog = bridgeFailure(rosterQ.error).code === 'not_implemented';
  const roster = noCatalog ? NO_ROSTER : rosterQ.data;
  const roles = roster?.filter((c) => !c.damaged);
  const inactive = host.known && host.current === null && host.avatar?.state === 'stopped' && !roles?.some((c) => c.active);
  const ch = inactive ? undefined : currentOf(roles, host.current);
  const current = ch?.id ?? '';
  const offline = host.avatar?.state != null && RUNTIME_DOWN.has(host.avatar.state);
  const switching = host.switching || shell.sw.phase === 'running';
  const list = useQuery({ queryKey: ['mmd', 'list'], queryFn: async () => { const r = await getBridge().mmd.list(); if (!r.ok) throw new Error(motionImportReason(r.reason, r.detail)); return r.entries; }, enabled: dance });
  const refresh = () => {
    // 换音源 keeps the id, so the loudness lane comes only from a new read.
    void qc.invalidateQueries({ queryKey: ['mmd', 'detail'] });
    return qc.invalidateQueries({ queryKey: ['mmd', 'list'] });
  };
  // The dances of the import whose result shows.
  const [imported, setImported] = useState<string[]>([]);
  const mmdImport = useMmdImport((added) => {
    setImported(added.map((a) => a.id));
    if (added[0]) {
      setSel(added[0].id);
      setRequest((r) => r + 1);
    } else replay();
    return refresh();
  });
  // Files dropped on her open this page with `?drop=`: they are scanned as if picked here, once, as the token is good for one scan.
  const dropped = params.get('drop');
  const scanned = useRef('');
  useEffect(() => {
    if (!dropped || !dance || scanned.current === dropped) return;
    scanned.current = dropped;
    mmdImport.scan({ drop: dropped });
  }, [dropped]);
  if (mmdImport.running && imported.length > 0) setImported([]);
  const importing = useImportState();
  const [saving, setSaving] = useState(false);
  const change = (what: 'rename' | 'remove' | 'restore', call: Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>, done?: () => void) => {
    const failed = (reason: string) => toast(t(`page.${what}Failed`, { reason }), { severity: 'danger' });
    setSaving(true);
    call.finally(() => setSaving(false)).then(
      (r) => {
        if (!r.ok) return failed(motionImportReason(r.reason, r.detail));
        void refresh();
        done?.();
      },
      (e: unknown) => failed(shellReason(e)),
    );
  };
  const edits = {
    rename: (id: string, title: string) => change('rename', getBridge().mmd.rename(id, title)),
    remove: (id: string) => {
      const title = list.data?.find((e) => e.id === id)?.title ?? id;
      change('remove', getBridge().mmd.remove(id), () =>
        toast(t('page.removed', { title }), { action: { label: t('common:actions.undo'), onClick: () => change('restore', getBridge().mmd.restore(id)) } }));
    },
  };
  const [edit, setEdit] = useState<MotionEdit | null>(null);
  const [media, setMedia] = useState<MmdEntry | null>(null);
  // An open 改名, 删除 or 换音源 belongs to the character it was opened on.
  const [editOf, setEditOf] = useState(current);
  if (editOf !== current) {
    setEditOf(current);
    setEdit(null);
    setMedia(null);
  }
  // 舞蹈 turned off closes every dialog over a dance.
  useEffect(() => {
    if (dance) return;
    setEdit(null);
    setMedia(null);
    mmdImport.cancel();
  }, [dance]);
  // A link's dance (`?sel=`) is selected when the page opens and when a new link lands.
  const linked = params.get('sel') ?? undefined;
  const [sel, setSel] = useState(linked);
  const [landed, setLanded] = useState(linked);
  if (linked !== landed) {
    setLanded(linked);
    if (linked) setSel(linked);
  }
  // A narrow scene draws the panel as a drawer over the stage: the lit MMD rail cell opens and closes it.
  const [drawer, setDrawer] = useState(true);
  const opRef = useRef<HTMLDivElement>(null);
  // The play bar sits under the timeline, not along the scene's foot; `data-deck` only lifts the panel (a drawer when narrow) clear of it.
  useSceneReport(opRef, false, shell.onScene);
  const [query, setQuery] = useState('');
  const [modes, setModes] = useState(ONCE);
  const loop = modes.loop === 'one';
  // The dance the desktop loops for her: 停止桌面播放 takes the place of 桌面播放. A switch, her stopping or another play on the desktop ends the loop.
  const [looping, setLooping] = useState<{ character: string; id: string } | null>(null);
  if (looping && (looping.character !== current || offline)) setLooping(null);
  useEffect(() => {
    if (!looping) return;
    // Reports of what played before the loop came in may still arrive until the loop's own first one.
    let seen = false;
    return getBridge().avatar.onActionProgress((p) => {
      if (p?.id === looping.id) seen = true;
      else if (seen) setLooping(null);
    });
  }, [looping]);
  // The import result shown last; picking another dance folds it away until the next import.
  const [seen, setSeen] = useState<typeof mmdImport.note>(null);
  const [request, setRequest] = useState(0);
  // The stage's place in the dance, and the one it goes back to once it plays again with another mix.
  const heard = useRef<PreviewPosition | null>(null);
  const again = useRef<PreviewPosition | null>(null);
  const replay = () => {
    // A load that has not shown yet has ended the place it goes back to.
    again.current ??= heard.current;
    setRequest((r) => r + 1);
  };
  const [stageError, setStageError] = useState<string>();
  useEffect(() => getBridge().avatar.preview.onPosition((p) => {
    heard.current = p;
    setStageError(p?.stageError);
  }), []);

  const noCharacter = roster?.length === 0 ? t('page.noOperators') : null;
  const blocked = noCharacter ?? (!ch ? t('page.loadingOperator') : offline ? t('page.processDown') : switching ? t('page.switching') : null);
  const editOff = blocked ?? (saving ? t('page.editBusy') : null);
  const importOff = blocked ?? (mmdImport.running || importing.running ? t('page.importing') : null);
  // An import of dances leaves her as she is; any other loads her again.
  const playOff = blocked ?? (importing.running && importing.kind !== 'mmd' ? t('page.importing') : null);
  // Off, the cache of a read before stays unused.
  const entries = dance && ch ? (list.data ?? []) : [];
  const rows = useMemo(() => found(entries, query), [list.data, dance, ch == null, query]);
  const picked = rows.find((e) => e.id === sel) ?? rows[0];
  const why = picked ? notPlayable(picked, current) : null;
  const playable = picked != null && why == null;
  const playableIds = useMemo(() => new Set(entries.filter((e) => e.failed[current] === undefined).map((e) => e.id)), [list.data, dance, ch == null, current]);
  // Only the dance the desktop plays: her reports, 4 a second, draw the timeline alone.
  const [deskId, setDeskId] = useState<string | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress((p) => setDeskId(p?.id ?? null)), []);
  const native = useNative().data;
  const settings = useSettingsModel({ native, everyUndo: true });
  const trackRow = native?.rows['rnd.track'];
  const track =
    native && trackRow?.options
      ? {
          options: [...trackRow.options].sort((x, y) => Number(x.value !== 'stage') - Number(y.value !== 'stage')),
          value: String(native.saved['rnd.track'] ?? trackRow.default),
          onChange: (v: string) => void settings.set('rnd.track', v),
        }
      : null;
  const desk = picked != null && deskId === picked.id;
  const controlStage = (c: PlayControl) =>
    void getBridge().avatar.preview.control(c).catch((e: unknown) => {
      toast(t('page.previewControlFailed', { reason: shellReason(e) }), { severity: 'danger' });
    });
  const onDesk = desk || (looping?.character === current && looping.id === picked?.id);
  const detailQ = useQuery({
    queryKey: ['mmd', 'detail', picked?.id ?? '', current],
    queryFn: async () => {
      const r = await getBridge().mmd.detail(picked!.id);
      if (r.ok) return r.detail;
      // The list has why it cannot be made for her.
      void qc.invalidateQueries({ queryKey: ['mmd', 'list'] });
      throw new Error(motionImportReason(r.reason, r.detail));
    },
    enabled: dance && playable,
    // Each read runs dance_tool over the whole music file; refresh() reads it again after a change.
    staleTime: Infinity,
  });
  // Whichever plays it moves at once; the stage under a desktop play has let go of its music.
  const sound = useSound(picked, (c) => (desk ? void getBridge().avatar.controlAction(c).catch(() => {}) : controlStage(c)), async (mixed) => {
    if (mixed) replay();
    return refresh();
  });
  const sung = sound.value?.lyrics;
  const setlist = useSetlist(current, playableIds, dance && !offline && !switching, sound.saved);
  const listOff = playOff ?? setlist.off;
  // The setlist's own speed while it plays the dance shown.
  const listed = desk && setlist.now.playing && setlist.now.id === picked.id;
  const speed = listed ? setlist.modes.speed : modes.speed;
  const changeModes = (m: typeof modes) => {
    if (listed) setlist.setModes({ ...setlist.modes, speed: m.speed });
    setModes(m);
  };
  useEffect(() => {
    controlStage({ op: 'rate', rate: modes.speed });
  }, [modes.speed]);
  useEffect(() => {
    if (onDesk || setlist.now.playing) void getBridge().avatar.controlAction({ op: 'rate', rate: speed }).catch(() => {});
  }, [speed]);
  const pick = (e: MmdEntry) => {
    setSel(e.id);
    setSeen(mmdImport.note);
    setRequest((r) => r + 1);
  };
  const play = (id: string) => {
    const of = current;
    void sound.saved().then(() => getBridge().avatar.playAction(id, modes.speed, { loop })).then(
      () => setLooping(loop ? { character: of, id } : null),
      (e: unknown) => {
        const code = bridgeFailure(e).code ?? '';
        if (code === 'plugin_off') return toast(offReason('dance'), { severity: 'warning' });
        if (!playStopped(code)) toast(PLAY_REFUSED[code] ?? t('page.playFailed'), { severity: playRefusedSeverity(code) });
      },
    );
  const stop = () => void getBridge().dances.stop().catch(failed('page.stopFailed'));
  const option = async (id: string, o: Pick<MmdMedia, 'useCamera' | 'footIk'>) => {
    setSaving(true);
    await sound.saved();
    const reason = await refused(getBridge().mmd.setMedia(id, o));
    if (reason !== null) toast(t('inspector.offsetFailed', { reason }), { severity: 'danger' });
    else if (staged.current === id) replay();
    setSaving(false);
    await refresh();
  };
  const stop = () =>
    void getBridge().avatar.stopAction().then(
      () => setLooping(null),
      (e: unknown) => toast(t('page.stopFailed', { reason: shellReason(e) }), { severity: 'danger' }),
    );
  const add = (...more: string[]) => setlist.put([...setlist.items, ...more]);
  const addable = (id: string) => playableIds.has(id) && !queue.has(id);
  const onKey = (e: MmdEntry, key: string) => {
    if ((key === 'Enter' || key === '+') && addable(e.id) && listOff == null) add(e.id);
    else if (key === 'F2' && editOff == null) setEdit({ kind: 'rename', id: e.id, title: e.title });
    else if (key === 'Delete' && editOff == null) setEdit({ kind: 'remove', id: e.id });
    else return false;
    return true;
  };

  const status: StatusLine | null =
    mmdImport.running || importing.running
      ? { kind: 'import', title: importing.title, stage: importStageLabel(importing.stage), done: importing.done ?? 0, total: importing.total ?? 0, fraction: importing.fraction,
          stop: importing.kind === 'mmd' && importing.total ? { stopping: mmdImport.stopping, onStop: mmdImport.stop } : null }
      : mmdImport.note && mmdImport.note !== seen
        ? { kind: 'note', ...mmdImport.note }
        : null;
  const band = ch != null && playableIds.size > 0;
  const byId = useMemo(() => new Map(list.data?.map((e) => [e.id, e])), [list.data]);
  const cards = useMemo(() => setlist.items.map((id) => byId.get(id)!), [setlist.items, byId]);
  const queue = useMemo(() => new Map(setlist.items.map((id, i) => [id, i + 1])), [setlist.items]);

  // A row's own + adds one dance; these keys are for several.
  const addKey = (more: string[], label: string) =>
    more.length > 1 && (
      <Btn size="sm" icon="plus" disabled={listOff != null} disabledReason={listOff ?? ''} onClick={() => add(...more)}>
        {label}
      </Btn>
    );
  const addShown = rows.map((e) => e.id).filter(addable);
  const addImported = imported.filter(addable);
  // The import's result has the key while the library shows the same dances.
  const sameAdd = status?.kind === 'note' && addShown.length === addImported.length && new Set([...addShown, ...addImported]).size === addShown.length;

  const importLabel = t(mmdImport.running ? 'page.importBusy' : 'page.importMmd');
  // An empty library has nothing to play: importing is then the screen's one primary action, in the library's middle.
  const importKey = (primary: boolean) =>
    bridge.capabilities.filesOrFolderPicker || importOff != null ? (
      <Btn
        variant={primary ? 'primary' : 'ghost'}
        size={primary ? 'lg' : 'sm'}
        icon="plus"
        {...(primary ? { tail: 'chev' as const } : {})}
        disabled={importOff != null}
        disabledReason={importOff ?? ''}
        tip={t('page.importTip')}
        onClick={() => mmdImport.scan({ folder: false })}
      >
        {importLabel}
      </Btn>
    ) : (
      <Menu
        label={importLabel}
        align="right"
        items={[
          { kind: 'item', label: t('page.pickFiles'), icon: 'file', onSelect: () => mmdImport.scan({ folder: false }) },
          { kind: 'item', label: t('page.pickFolder'), icon: 'folder', onSelect: () => mmdImport.scan({ folder: true }) },
        ]}
      />
    );
  const failedSwitch = shell.sw.phase === 'failed' ? shell.sw : null;
  const framed = picked?.stage && playable && !desk && stageError === undefined;
  const cannot = picked && why != null ? t('page.notPlayable', { title: picked.title, why }) : null;

  return (
    <div ref={opRef} className={`${opStyles.op} ${styles.page}`} data-page="mmd" data-view="mmd" data-panel="wide" data-deck={entries.length > 0 || undefined} data-drawer={drawer ? undefined : 'closed'} data-theme="light">
      <ReadIssue shell q={list} what={t('reads.library')} />
      {/* The stage says that the dance is being made, which this read waits for too. */}
      {(!picked || bakes[picked.id] === undefined) && <ReadIssue shell q={detailQ} what={t('reads.detail')} />}
      <PageHeaderSlot
        right={framed && <span className={styles.top} />}
        tabs={<HeadStrip roster={roster ?? NO_ROSTER} current={current} pending={shell.pending} offline={offline} importing={mmdImport.running || importing.running} onPick={shell.onPick} onImport={shell.onImport} />}
      />
      <SettingsOverlays model={settings} />
      {(roster || !rosterQ.isError) && (
        <>
          {framed && <div className={styles.frame} />}
          <div className={styles.left}>
            <Stage
              character={current}
              action={playable && !desk ? picked.id : undefined}
              making={picked ? (bakes[picked.id] ?? null) : null}
              request={request}
              onLive={() => {
                const at = again.current;
                again.current = null;
                if (at === null || at.action !== picked?.id) return;
                heard.current = at;
                controlStage({ op: 'seek', at: at.t });
                if (at.playing) controlStage({ op: 'resume' });
              }}
              loop={loop}
              blocked={offline || switching}
              why={ch ? (offline ? t('page.processDown') : switching ? t('page.switching') : null) : null}
              desk={desk}
              stageError={stageError}
              lyrics={sung?.shown && detailQ.data?.lyrics ? { words: detailQ.data.lyrics, offsetS: (sound.value?.bgm?.offsetS ?? 0) + sung.offsetS, rate: modes.speed } : null}
              failure={failedSwitch ? { text: t('page.switchFailed', { name: failedSwitch.target.name, reason: failedSwitch.reason }), onRetry: shell.onRetry, onDismiss: shell.onDismiss } : null}
            />
            {picked && (
              <div className={styles.tlAt} data-theme="dark">
                <DeskTimeline
                  entry={picked}
                  detail={detailQ.data ?? null}
                  previewing={playable && !desk}
                  onPreview={controlStage}
                  volume={native ? { value: Number(native.saved.danceVolume ?? 1), onChange: (v) => settings.save({ danceVolume: v }, t('features:character.transport.volume')) } : null}
                />
              </div>
            )}
            {entries.length > 0 && (
              <div className={styles.deskAt} data-theme="dark">
                <FootBar
                  look="desk"
                  label={t('page.deckAria')}
                  hint={
                    <>
                      {track && (
                        <>
                          <span className={styles.cap}>{t('page.deskOn')}</span>
                          <GameSeg width="auto" label={t('page.danceTrack')} value={track.value} options={track.options} onChange={track.onChange} />
                        </>
                      )}
                      {cannot != null && (
                        <span className={styles.note} title={cannot}>
                          {cannot}
                        </span>
                      )}
                      {playable && <InfoTip>{t('page.danceOnly')}</InfoTip>}
                    </>
                  }
                  actions={
                    playable && (
                      <PlayBar variant="primary" modes={{ ...modes, speed }} onModes={changeModes} label={t('page.playDesk')} stopLabel={t('page.stopDesk')} playing={onDesk} off={playOff} onPlay={() => play(picked.id)} onStop={stop} />
                    )
                  }
                />
              </div>
            )}
          </div>
          <Panel label={t('common:nav.dance')} pane="mmd">
            {!dance && (
              <section className={styles.lib} aria-label={t('page.libraryAria')}>
                <PowerState state="off" mode="block" title={t('plugins:dance')} reason={offReason('dance')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate(switchRoute('dance')) }}>
                  {null}
                </PowerState>
              </section>
            )}
            {dance && (
              <div className={styles.shelf}>
                <section className={styles.lib} aria-label={t('page.libraryAria')}>
                  {noCharacter ? (
                    <p className={styles.why}>{noCharacter}</p>
                  ) : (
                    <Library
                      action={importKey(false)}
                      empty={importKey(true)}
                      data={ch ? list.data : undefined}
                      failed={list.isError}
                      current={current}
                      sel={picked?.id}
                      onPick={pick}
                      rows={rows}
                      queue={queue}
                      onAdd={add}
                      addOff={listOff}
                      onKey={onKey}
                      under={
                        <>
                          {entries.length > 0 && (
                            <div className={styles.find}>
                              <SearchField value={query} label={t('page.searchLabel')} placeholder={t('page.searchPlaceholder')} shortcut={keyText('⌘F')} onChange={setQuery} />
                              {!sameAdd && addKey(addShown, t('library.addAll'))}
                            </div>
                          )}
                          {status && <Status line={status} end={addKey(addImported, t('library.add'))} />}
                        </>
                      }
                      open={(e) => (
                        <Inspector
                          entry={e}
                          detail={detailQ.data ?? null}
                          sound={sound}
                          editOff={editOff}
                          // The list may not have the last change yet.
                          onMedia={() => setMedia({ ...e, bgm: e.bgm && { ...e.bgm, ...sound.value?.bgm }, vocal: e.vocal && { ...e.vocal, ...sound.value?.vocal }, lyrics: e.lyrics && { ...e.lyrics, ...sound.value?.lyrics } })}
                          onRename={() => setEdit({ kind: 'rename', id: e.id, title: e.title })}
                          onRemove={() => setEdit({ kind: 'remove', id: e.id })}
                        />
                      )}
                    />
                  )}
                </section>
                {band && (
                  <div className={styles.set}>
                    <Setlist who={ch.name} cards={cards} list={setlist} blocked={listOff} />
                  </div>
                )}
              </div>
            )}
          </Panel>
        </>
      )}
      <Rail value="mmd" onGo={goTo} onCurrent={() => setDrawer((d) => !d)} />
      {edit && <MotionEditDialog edit={edit} removeNote={t('page.removeNote')} onEdit={setEdit} library={edits} />}
      {mmdImport.pending && <ImportDialog key={mmdImport.pending.token} token={mmdImport.pending.token} scan={mmdImport.pending.scan} folder={mmdImport.pending.folder} onImport={mmdImport.confirm} onCancel={mmdImport.cancel} onPickFile={mmdImport.pickFile} onPickStage={mmdImport.pickScanStage} />}
      {media && (
        <MediaDialog
          entry={media}
          onCancel={() => setMedia(null)}
          onPick={mmdImport.pickMedia}
          onPickStage={mmdImport.pickStage}
          onSave={(m) => {
            setMedia(null);
            setSaving(true);
            void sound.saved().then(() => mmdImport.setMedia(media.id, m)).finally(() => setSaving(false));
          }}
        />
      )}
    </div>
  );
}

function DeskTimeline(p: Omit<ComponentProps<typeof Timeline>, 'desk' | 'onControl'>) {
  const transport = useActionTransport(toast);
  return <Timeline {...p} desk={transport.progress?.id === p.entry.id ? transport.progress : null} onControl={transport.control} />;
}

/** The lyrics where the stage's preview has the dance `action`. */
function StageLyrics({ action, ...lyrics }: NonNullable<StageProps['lyrics']> & { action: string }) {
  const [at, setAt] = useState<ComponentProps<typeof DanceLyrics>['at']>(null);
  useEffect(() => getBridge().avatar.preview.onPosition((p) => setAt(p && p.action === action ? { t: p.t, paused: !p.playing } : null)), [action]);
  return <DanceLyrics {...lyrics} className={styles.lyrics} at={at} />;
}

interface StageProps {
  character: string;
  /** The dance to preview; absent plays her idle. */
  action: string | undefined;
  /** 0–1 of the dance while it is made for her; null when it is not being made. */
  making: number | null;
  request: number;
  /** After each load that shows. */
  onLive: () => void;
  loop: boolean;
  blocked: boolean;
  why: string | null;
  desk: boolean;
  /** Why what stands behind her does not show, as the renderer says it. */
  stageError: string | undefined;
  /** Those of `action` to show over its preview. */
  lyrics: Omit<ComponentProps<typeof DanceLyrics>, 'at' | 'className'> | null;
  failure: { text: string; onRetry: () => void; onDismiss: () => void } | null;
}

function Stage(p: StageProps) {
  const { t } = useTranslation(['mmd', 'character', 'common', 'features']);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [grip, setGrip] = useState<HTMLDivElement | null>(null);
  const preview = useLivePreview(p.character ? el : null, { character: p.character, action: p.action, request: p.request, loop: p.loop, stage: true, blocked: p.blocked || p.desk });
  useEffect(() => {
    if (preview.phase === 'live') p.onLive();
  }, [preview.phase]);
  const on = !!p.character;
  const inspect = useInspect(on ? grip : null, el, `${p.character}|${p.action ?? ''}`);
  const why = p.why ?? (p.action && preview.phase === 'failed' && preview.failure.code === 'plugin_off' ? offReason('dance') : null);
  const failed = !why && preview.phase === 'failed' ? preview.message : null;
  const making = p.making != null ? t('page.making') : null;
  return (
    <div ref={setEl} className={styles.stage} data-preview-stage="" data-live={preview.phase === 'live' || undefined}>
      {on && <div ref={setGrip} className={styles.grip} data-inspect="" />}
      {on && !p.desk && !p.why && preview.phase !== 'failed' && (
        <span className={styles.src}>
          <Pill tone="neutral">{t('timeline.preview')}</Pill>
        </span>
      )}
      {(p.making ?? preview.progress) != null && (
        <div className={styles.load}>
          <LoadBar fraction={p.making ?? preview.progress!} />
        </div>
      )}
      {p.action && p.lyrics && !p.why && <StageLyrics key={p.action} action={p.action} {...p.lyrics} />}
      {on && !p.desk && inspect.moved && (
        <span className={styles.reset}>
          <IconBtn icon="look" label={t('character:stage.resetView')} onClick={inspect.reset} />
        </span>
      )}
      {p.desk && !p.blocked && (
        <div className={styles.desk} role="status">
          <b>{t('page.onDesk')}</b>
        </div>
      )}
      {p.failure && (
        <span className={styles.tag} data-at="switch" role="alert">
          {p.failure.text}
          <Btn variant="link" onClick={p.failure.onRetry}>
            {t('common:actions.retry')}
          </Btn>
          <Btn variant="link" onClick={p.failure.onDismiss}>
            {t('common:actions.close')}
          </Btn>
        </span>
      )}
      {(why ?? failed ?? making ?? p.stageError) && (
        <span className={styles.tag} role="status" title={why ?? failed ?? making ? undefined : p.stageError}>
          {why ?? failed ?? making ?? t('page.stageFailed')}
          {failed && (
            <Btn variant="link" onClick={preview.retry}>
              {t('page.retryPreview')}
            </Btn>
          )}
        </span>
      )}
    </div>
  );
}
