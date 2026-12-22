import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry, type MmdEntry, type PreviewControl, type PreviewView } from '../../bridge';
import { useRoster } from '../../data/roster';
import type { CharacterProfile } from '../../domain';
import i18next from '../../i18n';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, ErrBar, InfoTip, Menu, Pill, SearchField } from '../../ui';
import { FootBar, GameSeg, LoadBar, type GameTab } from '../../ui/game';
import { usePageParams } from '../../shell/feedback';
import { HeadStrip } from '../character/HeadStrip';
import opStyles from '../character/Operator.module.css';
import { useSceneReport, type SceneReport } from '../character/operatorScene';
import { Panel } from '../character/Panel';
import { Rail } from '../character/Rail';
import { saveSettings, useCharSettings } from '../character/settings';
import { GO } from '../character/Side';
import { stageFrame } from '../character/useInspect';
import type { SwitchState } from '../character/useSwitch';
import { Off } from '../memory/Power';
import { motionImportReason, PLAY_REFUSED, playRefusedSeverity, playStopped } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { useActionTransport } from '../../features/character/Transport';
import { currentOf, RUNTIME_DOWN, useHostCharacter, useMmdSync } from '../../features/character/useHostCharacter';
import { importStageLabel, useImportState } from '../../features/character/useImportState';
import { useMotionLibrary } from '../../features/character/useMotionLibrary';
import { PREVIEW_LAYER, useLivePreview } from '../../features/character/usePreview';
import { ImportDialog } from './ImportDialog';
import { Inspector } from './Inspector';
import { refusal } from './labels';
import { filtered, Library, notBaked, stateOf, type MmdFilter } from './Library';
import { MediaDialog } from './MediaDialog';
import { MocapTry } from './MocapTry';
import { Setlist } from './Setlist';
import { Status, type StatusLine } from './Status';
import { stopDesk } from './stopDesk';
import { Timeline } from './Timeline';
import { useMmdImport } from './useMmdImport';
import { useSetlist } from './useSetlist';
import styles from './Page.module.css';

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const NO_ROSTER: CharacterEntry[] = [];

type MmdTab = 'library' | 'mocap';

const TABS: Array<Omit<GameTab, 'label'> & { id: MmdTab }> = [
  { id: 'library', icon: 'radio' },
  { id: 'mocap', icon: 'g-shot' },
];

/** What the character page gives its MMD pane: the heads row's switch and the room under the scene. */
export interface MmdShell {
  /** The head a switch runs to; '' locks every head (a switch from the tray). */
  pending: string | null;
  onPick: (c: CharacterProfile) => void;
  /** The heads row's 「+」: the page's import. */
  onImport: () => void;
  /** The page's switch: a failed one is said on the stage, with 重试. */
  sw: SwitchState;
  onRetry: () => void;
  onDismiss: () => void;
  onScene?: (s: SceneReport) => void;
}

/** 角色 › MMD：左边舞台（页内预览）、时间线和桌面播放条，右边「舞蹈库 · 视频动捕」两个页签。舞蹈库由所有角色共用；选中的舞蹈在行下展开检查器，角色的演出列表在库下面。 */
export function MmdPage({ shell }: { shell: MmdShell }) {
  const { t } = useTranslation(['mmd', 'common', 'features', 'plugins']);
  const qc = useQueryClient();
  const bridge = getBridge();
  const canAvatar = bridge.capabilities.avatar;
  const canLoop = bridge.capabilities.actionLoop;
  const params = usePageParams();
  const host = useHostCharacter(canAvatar);
  // Off, the page reads nothing of dances: no library, sync, list of hers or scan of a drop.
  const dance = usePlugins().dance;
  const sync = useMmdSync(canAvatar && dance);
  const rosterQ = useRoster(canAvatar);
  const noCatalog = !canAvatar || codeOf(rosterQ.error) === 'not_implemented';
  const roster = noCatalog ? NO_ROSTER : rosterQ.data;
  const rosterError = !noCatalog && rosterQ.isError;
  const roles = roster?.filter((c) => !c.damaged);
  const inactive = host.known && host.current === null && host.avatar?.state === 'stopped' && !roles?.some((c) => c.active);
  const ch = inactive ? undefined : currentOf(roles, host.current);
  const current = ch?.id ?? '';
  const motions = useQuery({ queryKey: ['character', 'motions', current], queryFn: () => getBridge().avatar.actions(), enabled: canAvatar && dance && roster != null && host.shown != null });
  const offline = host.avatar?.state != null && RUNTIME_DOWN.has(host.avatar.state);
  const switching = host.switching || shell.sw.phase === 'running';
  const list = useQuery({ queryKey: ['mmd', 'list'], queryFn: () => getBridge().mmd.list(), enabled: canAvatar && dance });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['mmd', 'list'] });
    // 换音源 keeps the id, so the inspector's music and loudness lane come only from a new read.
    void qc.invalidateQueries({ queryKey: ['mmd', 'detail'] });
    void qc.invalidateQueries({ queryKey: ['character', 'motions'] });
  };
  const mmdImport = useMmdImport(refresh);
  // Files dropped on her open this page with `?drop=`: they are scanned as if picked here, once, as the token is good for one scan.
  const dropped = params.get('drop');
  const scanned = useRef('');
  useEffect(() => {
    if (!dropped || !dance || scanned.current === dropped) return;
    scanned.current = dropped;
    mmdImport.scan({ drop: dropped });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped]);
  const importing = useImportState();
  const library = useMotionLibrary({ character: current, onChanged: refresh });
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dance]);
  // A link's dance (`?sel=`) is selected when the page opens and when a new link lands.
  const linked = params.get('sel') ?? undefined;
  const [sel, setSel] = useState(linked);
  const [landed, setLanded] = useState(linked);
  if (linked !== landed) {
    setLanded(linked);
    if (linked) setSel(linked);
  }
  // A link's tab (`?view=mocap`) opens when the page opens and when a new link lands.
  const linkedTab = params.get('view');
  const [tab, setTab] = useState<MmdTab>(linkedTab === 'mocap' ? 'mocap' : 'library');
  const [tabLanded, setTabLanded] = useState(linkedTab);
  if (linkedTab !== tabLanded) {
    setTabLanded(linkedTab);
    setTab(linkedTab === 'mocap' ? 'mocap' : 'library');
  }
  const lib = tab === 'library';
  // A narrow scene draws the panel as a drawer over the stage: the lit MMD rail cell opens and closes it.
  const [drawer, setDrawer] = useState(true);
  const opRef = useRef<HTMLDivElement>(null);
  // The play bar sits under the timeline, not along the scene's foot; `data-deck` only lifts the panel (a drawer when narrow) clear of it.
  useSceneReport(opRef, false, shell.onScene);
  const [filter, setFilter] = useState<MmdFilter>('all');
  const [query, setQuery] = useState('');
  const [loopPick, setLoop] = useState(false);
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
  // Each click on a row plays its dance on the stage from the start.
  const [request, setRequest] = useState(0);

  const noCharacter = !canAvatar ? t('page.noRenderer') : roster?.length === 0 ? t('page.noOperators') : null;
  const blocked = noCharacter ?? (!ch ? t('page.loadingOperator') : offline ? t('page.processDown') : switching ? t('page.switching') : null);
  const editOff = blocked ?? (library.busy ? t('page.editBusy') : null);
  const playOff = blocked ?? (mmdImport.running || importing.running ? t('page.importing') : null);
  // A failed refetch keeps the old data; the library shows the failure, so nothing here acts on those entries. Off, the cache of a read before stays unused.
  const entries = dance && ch && list.data?.ok && !list.isError ? list.data.entries : [];
  const visible = filtered(entries, current, filter, query);
  const picked = visible.find((e) => e.id === sel) ?? visible[0];
  const why = picked ? notBaked(stateOf(picked, current)) : null;
  const baked = picked != null && why == null;
  // Her MMD dances: only these can be in her list.
  const mine = dance && ch ? (motions.data ?? []).filter((a) => a.id.startsWith('mmd_')) : [];
  const ids = mine.map((a) => a.id);
  const setlist = useSetlist(current, ids, toast, lib && dance && !offline && !switching);
  const listOff = playOff ?? setlist.off;
  // Only the dance the desktop plays: her reports, 4 a second, draw the timeline alone.
  const [deskId, setDeskId] = useState<string | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress((p) => setDeskId(p?.id ?? null)), []);
  // 舞蹈播放: where the desktop plays a dance, a config.json row like the character page's.
  const charSettings = useCharSettings(canAvatar);
  const native = charSettings.q.data;
  const trackRow = native?.rows['rnd.track'];
  const track =
    native && trackRow?.options
      ? {
          // 全屏居中 before 原地, as the play bar orders them.
          options: [...trackRow.options].sort((x, y) => Number(x.value !== 'stage') - Number(y.value !== 'stage')),
          value: String(native.saved['rnd.track'] ?? trackRow.default),
          onChange: (v: string) =>
            void saveSettings({ 'rnd.track': v }, { ok: t('common:status.saved'), fail: t('page.saveFailed', { label: trackRow.label }) }, native.rows, toast).then(
              (ok) => ok && charSettings.merge({ 'rnd.track': v }),
            ),
        }
      : null;
  const desk = picked != null && deskId === picked.id;
  const controlStage = (c: PreviewControl) =>
    void getBridge().avatar.preview.control(c).catch((e: unknown) => {
      toast(t('page.previewControlFailed', { reason: refusal(e) }), { severity: 'danger' });
    });
  const onDesk = desk || (looping?.character === current && looping.id === picked?.id);
  // Read again once some character has it baked: before that it is `not_baked`. The face mapping is the current character's, read
  // from another's bake until hers is done, so her bake reads it again too.
  const anyBaked = picked?.characters.some((c) => c.state === 'baked') ?? false;
  const detailQ = useQuery({
    queryKey: ['mmd', 'detail', picked?.id ?? '', current, anyBaked, baked],
    queryFn: () => getBridge().mmd.detail(picked!.id),
    enabled: canAvatar && dance && picked != null,
    // Each read runs motion_tool over the whole music file; refresh() reads it again after a change.
    staleTime: Infinity,
  });
  const detail = detailQ.data?.ok && detailQ.data.detail.id === picked?.id ? detailQ.data.detail : null;
  // `not_baked` is the dance not synced yet, not a failed read.
  const detailMiss = detailQ.data?.ok === false && detailQ.data.reason !== 'not_baked' ? detailQ.data : null;
  const detailError = detailQ.isError
    ? t('inspector.readFailed', { reason: refusal(detailQ.error) })
    : detailMiss
      ? t('inspector.readFailed', { reason: motionImportReason(detailMiss.reason, detailMiss.detail) })
      : null;

  const pick = (e: MmdEntry) => {
    setSel(e.id);
    setSeen(mmdImport.note);
    setRequest((r) => r + 1);
  };
  const play = (id: string) => {
    const loop = canLoop && loopPick;
    const of = current;
    void (loop ? getBridge().avatar.playAction(id, 1, { loop: true }) : getBridge().avatar.playAction(id, 1)).then(
      () => setLooping(loop ? { character: of, id } : null),
      (e: unknown) => {
        const code = codeOf(e) ?? '';
        if (!playStopped(code)) toast(PLAY_REFUSED[code] ?? i18next.t('mmd:page.playFailed'), { severity: playRefusedSeverity(code) });
      },
    );
  };
  const stop = () => void stopDesk().then((ok) => ok && setLooping(null));
  const add = (id: string) => setlist.put([...setlist.items, id]);
  const addable = (id: string) => ids.includes(id) && !setlist.items.includes(id);
  const onKey = (e: MmdEntry, key: string) => {
    if ((key === 'Enter' || key === '+') && addable(e.id) && listOff == null) add(e.id);
    else if (key === 'F2' && editOff == null) setEdit({ kind: 'rename', id: e.id, title: e.title });
    else if (key === 'Delete' && editOff == null) setEdit({ kind: 'remove', id: e.id });
    else return false;
    return true;
  };

  const syncWho = roster?.find((c) => c.id === sync.character)?.name ?? sync.character ?? '';
  const status: StatusLine | null =
    mmdImport.running || importing.running
      ? { kind: 'import', title: importing.title, stage: importStageLabel(importing.stage), fraction: importing.fraction }
      : sync.running
        ? { kind: 'sync', who: syncWho, stage: importStageLabel(sync.stage), done: sync.done, total: sync.total, fraction: sync.fraction }
        : mmdImport.note && mmdImport.note !== seen
          ? { kind: 'note', ...mmdImport.note }
          : null;
  const band = ch != null && ids.length > 0;
  const cards = setlist.items.map((id) => {
    const e = entries.find((x) => x.id === id);
    const a = mine.find((x) => x.id === id);
    return { id, title: e?.title ?? a?.label ?? id, durationS: e?.durationS ?? a?.durationS ?? null };
  });

  const bar = rosterError && (
    <div className={styles.bars}>
      <ErrBar message={t(roster ? 'page.rosterFailedCached' : 'page.rosterFailed')} onRetry={() => void rosterQ.refetch()} />
    </div>
  );

  const importLabel = t(mmdImport.running ? 'page.importBusy' : 'page.importMmd');
  // An empty library has nothing to play: importing is then the screen's one primary action, in the library's middle.
  const importKey = (primary: boolean) =>
    bridge.capabilities.filesOrFolderPicker || playOff != null ? (
      <Btn
        variant={primary ? 'primary' : 'ghost'}
        size={primary ? 'lg' : 'sm'}
        icon="plus"
        {...(primary ? { tail: 'chev' as const } : {})}
        disabled={playOff != null}
        disabledReason={playOff ?? ''}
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
  const unsynced = picked && why != null ? t('page.notSynced', { title: picked.title, why }) : null;

  return (
    <div ref={opRef} className={`${opStyles.op} ${styles.page}`} data-page="mmd" data-view="mmd" data-panel="wide" data-deck={(lib && entries.length > 0) || undefined} data-drawer={drawer ? undefined : 'closed'} data-theme="light">
      <PageHeaderSlot
        tabs={<HeadStrip roster={roster ?? NO_ROSTER} current={current} pending={shell.pending} offline={offline} importing={mmdImport.running || importing.running} onPick={shell.onPick} onImport={shell.onImport} />}
      />
      {bar}
      {(roster || !rosterError) && (
        <>
          <div className={styles.left}>
            <Stage
              character={current}
              action={lib && baked && !desk ? picked.id : undefined}
              request={request}
              loop={loopPick}
              blocked={offline || switching}
              why={ch ? (offline ? t('page.processDown') : switching ? t('page.switching') : null) : null}
              desk={lib && desk}
              failure={failedSwitch ? { text: t('page.switchFailed', { name: failedSwitch.target.name, reason: failedSwitch.reason }), onRetry: shell.onRetry, onDismiss: shell.onDismiss } : null}
            />
            {lib && picked && (
              <div className={styles.tlAt} data-theme="dark">
                <DeskTimeline
                  entry={picked}
                  detail={detail}
                  previewing={canAvatar && baked && !desk}
                  onPreview={controlStage}
                  baked={baked}
                  canLoop={canLoop}
                  loop={loopPick}
                  onLoop={setLoop}
                />
              </div>
            )}
            {lib && entries.length > 0 && (
              <div className={styles.deskAt} data-theme="dark">
                <FootBar
                  look="desk"
                  label={t('page.deckAria')}
                  hint={
                    <>
                      {/* Where a dance plays means nothing before there is one. */}
                      {track && (
                        <>
                          <span className={styles.cap}>{t('page.deskOn')}</span>
                          <GameSeg width="auto" label={t('page.danceTrack')} value={track.value} options={track.options} onChange={track.onChange} />
                        </>
                      )}
                      {unsynced != null && (
                        <span className={styles.note} title={unsynced}>
                          {unsynced}
                        </span>
                      )}
                      {picked && baked && <InfoTip>{t('page.danceOnly')}</InfoTip>}
                    </>
                  }
                  actions={
                    !picked || !baked ? undefined : onDesk ? (
                      <Btn variant="secondary" size="deck" disabled={playOff != null} disabledReason={playOff ?? ''} onClick={stop}>
                        {t('page.stopDesk')}
                      </Btn>
                    ) : (
                      <Btn variant="primary" size="deck" tail="chev" disabled={playOff != null} disabledReason={playOff ?? ''} onClick={() => play(picked.id)}>
                        {t('page.playDesk')}
                      </Btn>
                    )
                  }
                />
              </div>
            )}
          </div>
          <Panel tabs={TABS.map((x) => ({ ...x, label: t(x.id === 'library' ? 'page.tabLibrary' : 'page.tabMocap') }))} value={tab} onTab={(id) => setTab(id as MmdTab)} pane="mmd">
            {lib && !dance && (
              <section className={styles.lib} aria-label={t('page.libraryAria')}>
                <Off plugin="dance" title={t('plugins:dance')} reason={offReason('dance')}>
                  {null}
                </Off>
              </section>
            )}
            {lib && dance && (
              <>
                <section className={styles.lib} aria-label={t('page.libraryAria')}>
                  {noCharacter ? (
                    <p className={styles.why}>{noCharacter}</p>
                  ) : (
                    <Library
                      action={importKey(false)}
                      empty={importKey(true)}
                      data={ch ? list.data : undefined}
                      error={list.isError && (codeOf(list.error) ?? null)}
                      onRetry={() => void list.refetch()}
                      current={current}
                      sel={picked?.id}
                      onPick={pick}
                      filter={filter}
                      onFilter={setFilter}
                      query={query}
                      place={(e) =>
                        !ids.includes(e.id)
                          ? null
                          : setlist.items.includes(e.id)
                            ? { queue: setlist.items.indexOf(e.id) + 1 }
                            : { onAdd: () => add(e.id), addOff: listOff }
                      }
                      onKey={onKey}
                      under={
                        <>
                          {entries.length > 0 && <SearchField look="capsule" value={query} label={t('page.searchLabel')} placeholder={t('page.searchPlaceholder')} onChange={setQuery} />}
                          {status && <Status line={status} />}
                        </>
                      }
                      open={(e) => (
                        <Inspector
                          entry={e}
                          detail={detail}
                          readError={detailError}
                          onRetry={() => void detailQ.refetch()}
                          editOff={editOff}
                          onMedia={() => setMedia(e)}
                          onRename={() => setEdit({ kind: 'rename', id: e.id, title: e.title })}
                          onRemove={() => setEdit({ kind: 'remove', id: e.id })}
                        />
                      )}
                    />
                  )}
                </section>
                {band && <Setlist who={ch.name} cards={cards} list={setlist} blocked={listOff} />}
              </>
            )}
            {/* Kept mounted under 舞蹈库 so a capture still running lands its clip here. */}
            <section className={styles.lib} aria-label={t('page.tabMocap')} hidden={lib}>
              {noCharacter ? <p className={styles.why}>{noCharacter}</p> : <MocapTry character={current} toast={toast} hidden={lib} />}
            </section>
          </Panel>
        </>
      )}
      <Rail value="mmd" onGo={(item) => GO[item]()} onCurrent={() => setDrawer((d) => !d)} />
      {edit && <MotionEditDialog edit={edit} removeNote={t('page.removeNote')} onEdit={setEdit} library={library} />}
      {mmdImport.pending && <ImportDialog key={mmdImport.pending.token} token={mmdImport.pending.token} scan={mmdImport.pending.scan} onImport={mmdImport.confirm} onCancel={mmdImport.cancel} onPickAudio={mmdImport.pickAudio} />}
      {media && (
        <MediaDialog
          entry={media}
          onCancel={() => setMedia(null)}
          onSave={(m) => {
            setMedia(null);
            mmdImport.setMedia(media.id, m);
          }}
        />
      )}
    </div>
  );
}

/** The timeline with the desktop's play of its dance and the control of it. */
function DeskTimeline(p: Omit<ComponentProps<typeof Timeline>, 'desk' | 'onControl'>) {
  const transport = useActionTransport(toast);
  return <Timeline {...p} desk={transport.progress?.id === p.entry.id ? transport.progress : null} onControl={transport.control} />;
}

interface StageProps {
  character: string;
  /** The dance to preview; absent plays her idle. */
  action: string | undefined;
  request: number;
  loop: boolean;
  /** She is not running or a switch runs: no preview. */
  blocked: boolean;
  why: string | null;
  /** The desktop plays the selected dance: the preview stops. */
  desk: boolean;
  /** A switch that failed: its line, 重试 and 关闭. */
  failure: { text: string; onRetry: () => void; onDismiss: () => void } | null;
}

/** 舞台：外壳把页内预览按这支舞的镜头和音乐画在这个矩形里，停在第 0 帧等时间线的播放键；里面不放可点的东西。 */
function Stage(p: StageProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const preview = useLivePreview(p.character ? el : null, { character: p.character, action: p.action, request: p.request, loop: p.loop, stage: true, blocked: p.blocked || p.desk });
  // The stage's place in the preview layer goes to the shell as the view's frame, at most once a frame and only when it changed.
  const on = !!p.character;
  useEffect(() => {
    if (!el || !on) return;
    const send = (v: PreviewView) => void getBridge().avatar.preview.view(v).catch(() => {});
    let frame = 0;
    let sent = '';
    const flush = () => {
      frame = 0;
      const v: PreviewView = { turn: 0, zoom: 1, frame: stageFrame(el) };
      const key = JSON.stringify(v);
      if (key === sent) return;
      sent = key;
      send(v);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(flush);
    };
    flush();
    window.addEventListener('resize', schedule);
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(el);
    const layer = document.querySelector(PREVIEW_LAYER);
    if (layer) ro?.observe(layer);
    return () => {
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
      cancelAnimationFrame(frame);
      send({ turn: 0, zoom: 1, frame: [0, 0, 1, 1] });
    };
  }, [el, on]);
  const failed = !p.why && preview.phase === 'failed' ? preview.message : null;
  return (
    <div ref={setEl} className={styles.stage} data-preview-stage="" data-live={preview.phase === 'live' || undefined}>
      <span className={styles.ticks} aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
      {on && !p.desk && !p.why && preview.phase !== 'failed' && (
        <span className={styles.src} data-theme="dark">
          <Pill tone="neutral">{t('timeline.preview')}</Pill>
        </span>
      )}
      {preview.progress != null && (
        <div className={styles.load}>
          <LoadBar fraction={preview.progress} />
        </div>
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
      {(p.why ?? failed) && (
        <span className={styles.tag} role="status">
          {p.why ?? failed}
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
