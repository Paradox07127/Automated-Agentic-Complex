import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DanceLoop, DancesPlay } from '../../../../protocol/ui-bridge/dances.mts';
import type { DanceTrim, MmdMedia, PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type CharacterEntry, type MmdEntry } from '../../bridge';
import type { PreviewPosition } from '../../bridge/motionOverrides';
import { useRoster } from '../../data/roster';
import { useNative } from '../../data/settings';
import type { CharacterProfile } from '../../domain';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { navigate } from '../../shell/nav';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, IconBtn, Menu, ReadIssue } from '../../ui';
import { LoadBar, PowerState } from '../../ui/game';
import { Confirm, usePageParams } from '../../shell/feedback';
import { HeadStrip } from '../character/HeadStrip';
import opStyles from '../character/Operator.module.css';
import { useSceneReport, type SceneReport } from '../character/operatorScene';
import { Rail } from '../character/Rail';
import { goTo } from '../character/Side';
import { useInspect } from '../character/useInspect';
import type { SwitchState } from '../character/useSwitch';
import { useSettingsModel } from '../settings/model';
import { SettingsOverlays } from '../settings/SettingsOverlays';
import { motionImportReason, PLAY_REFUSED, playRefusedSeverity, playStopped } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { useDances } from '../../features/character/useDances';
import { currentOf, RUNTIME_DOWN, useHostCharacter, useMmdBakes } from '../../features/character/useHostCharacter';
import { importStageLabel, useImportState } from '../../features/character/useImportState';
import { useLivePreview } from '../../features/character/usePreview';
import { DanceLyrics } from '../../features/character/DanceLyrics';
import { Backdrop } from './Backdrop';
import { Deck } from './Deck';
import { ImportDialog } from './ImportDialog';
import { MediaDialog } from './MediaDialog';
import { Offsets } from './Offsets';
import { Shelf, type ShelfHandle } from './Shelf';
import { Status, type StatusLine } from './Status';
import { notPlayable } from './shelfRows';
import { useMmdImport } from './useMmdImport';
import { useSound } from './useSound';
import styles from './Page.module.css';

const NO_ROSTER: CharacterEntry[] = [];
/** A play on the stage that stops this near the end of the dance has ended, not been paused. */
const END_S = 0.1;

export interface MmdShell {
  /** The head a switch runs to; '' locks every head (a switch from the tray). */
  pending: string | null;
  onPick: (c: CharacterProfile) => void;
  onImport: () => void;
  sw: SwitchState;
  onRetry: () => void;
  onDismiss: () => void;
  onScene?: (s: SceneReport) => void;
  /** Under the preview, over the whole window: the page draws its ground in it. */
  ground?: HTMLElement | null;
}

/** What a dance removed in one go names in its confirm; more are only counted. */
const NAMED = 12;

type Answer = { ok: true } | { ok: false; reason: string; detail?: string };
/** Why a change of the library did not go through; null when it did. */
const refused = (call: Promise<Answer>): Promise<string | null> => call.then((r) => (r.ok ? null : motionImportReason(r.reason, r.detail)), shellReason);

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
  const mmdImport = useMmdImport((added, changed) => {
    if (added[0]) {
      setSel(added[0].id);
      setRequest((r) => r + 1);
    } else if (changed === staged.current) replay();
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
  const importing = useImportState();
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState<MotionEdit | null>(null);
  const [removing, setRemoving] = useState<MmdEntry[] | null>(null);
  const [media, setMedia] = useState<MmdEntry | null>(null);
  /** One after another up to the first that fails, which it tells of; resolves with those that went through. */
  const change = async (what: 'rename' | 'remove' | 'restore', ids: string[], call: (id: string) => Promise<Answer>) => {
    const done: string[] = [];
    setSaving(true);
    for (const id of ids) {
      const reason = await refused(call(id));
      if (reason !== null) {
        toast(t(`page.${what}Failed`, { reason }), { severity: 'danger' });
        break;
      }
      done.push(id);
    }
    setSaving(false);
    void refresh();
    return done;
  };
  const rename = (id: string, title: string) => void change('rename', [id], () => getBridge().mmd.rename(id, title));
  const remove = async (gone: MmdEntry[]) => {
    const { mmd } = getBridge();
    if (gone.some((e) => e.id === onDesk?.id)) {
      try {
        await getBridge().dances.stop();
      } catch (e) {
        return failed('page.stopFailed')(e);
      }
    }
    const ids = await change('remove', gone.map((e) => e.id), mmd.remove);
    if (ids.length === 0) return;
    let left = ids;
    const back = async () => {
      const going = left;
      left = [];
      const done = await change('restore', going, mmd.restore);
      left = going.filter((id) => !done.includes(id));
    };
    shelf.current?.changed(back);
    toast(ids.length === 1 ? t('page.removed', { title: gone[0]!.title }) : t('page.removedCount', { count: ids.length }),
      { action: { label: t('common:actions.undo'), onClick: () => void back() } });
  };
  // An open 改名, 删除 or 换音源 belongs to the character it was opened on.
  const [editOf, setEditOf] = useState(current);
  if (editOf !== current) {
    setEditOf(current);
    setEdit(null);
    setRemoving(null);
    setMedia(null);
  }
  // 舞蹈 turned off closes every dialog over a dance.
  useEffect(() => {
    if (dance) return;
    setEdit(null);
    setRemoving(null);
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
  const opRef = useRef<HTMLDivElement>(null);
  useSceneReport(opRef, false, shell.onScene);
  const shelf = useRef<ShelfHandle>(null);
  // The import result shown last; picking another dance folds it away until the next import.
  const [seen, setSeen] = useState<typeof mmdImport.note>(null);
  const [request, setRequest] = useState(0);
  // The stage's place in the dance, and the one it goes back to once it plays again with another mix.
  const heard = useRef<PreviewPosition | null>(null);
  const again = useRef<PreviewPosition | null>(null);
  /** The dance shown; a save that ends later asks for the one shown by then. */
  const showing = useRef<string>(undefined);
  const goBack = () => {
    // A load that has not shown yet has ended the place it goes back to.
    if (again.current?.action !== showing.current) again.current = heard.current;
  };
  /** `part`: the part she now dances, where that changed; a place it leaves out gives way to its start. */
  const replay = (part?: DanceTrim | null) => {
    goBack();
    if (part && again.current && (again.current.t < part.from || again.current.t >= part.to)) again.current = { ...again.current, t: part.from };
    setRequest((r) => r + 1);
  };
  /** The dance and the character whose load the stage has shown. */
  const begun = useRef<string>(undefined);
  const [stageError, setStageError] = useState<string>();
  /** The dance that moves on the stage. */
  const [moving, setMoving] = useState<string | null>(null);
  /** The dance whose place on the stage is known. */
  const [stands, setStands] = useState<string | null>(null);
  const ended = useRef(() => {});
  /** The second at which the dance shown is over. */
  const endsAt = useRef(Infinity);
  useEffect(() => getBridge().avatar.preview.onPosition((p) => {
    const was = heard.current;
    heard.current = p;
    setStageError(p?.stageError);
    setMoving(p?.playing ? p.action : null);
    setStands(p?.action ?? null);
    if (!p || p.playing || !was?.playing || was.action !== p.action || p.action !== staged.current) return;
    // Past the part she dances, the preview goes on to the file's end.
    const end = was.t > endsAt.current ? p.duration : Math.min(p.duration, endsAt.current);
    if (Math.abs(p.t - end) <= END_S) ended.current();
  }), []);

  const noCharacter = roster?.length === 0 ? t('page.noOperators') : null;
  const blocked = noCharacter ?? (!ch ? t('page.loadingOperator') : offline ? t('page.processDown') : switching ? t('page.switching') : null);
  const editOff = blocked ?? (saving ? t('page.editBusy') : null);
  const importOff = blocked ?? (mmdImport.running || importing.running ? t('page.importing') : null);
  // An import of dances leaves her as she is; any other loads her again.
  const playOff = blocked ?? (importing.running && importing.kind !== 'mmd' ? t('page.importing') : null);
  // Off, the cache of a read before stays unused. Newest first, as the list shows them.
  const entries = dance && ch ? (list.data ?? []).toSorted((a, b) => b.importedAt - a.importedAt) : [];
  const why = (e: MmdEntry) => notPlayable(e, current);
  const dances = useDances(dance);
  // Her reports, 4 a second, draw the player alone.
  const [run, setRun] = useState<{ id: string; paused: boolean; rate: number } | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress((p) => setRun((was) => (p === null ? null : was?.id === p.id && was.paused === p.paused && was.rate === p.rate ? was : { id: p.id, paused: p.paused, rate: p.rate }))), []);
  // One counted in or being made for the desktop is the desktop's already.
  const onDesk = entries.find((e) => e.id === (dances.state?.now ?? dances.state?.coming ?? run?.id));
  // The page follows the desktop, and stays on its last dance once it stops.
  const [followed, setFollowed] = useState<string>();
  if (followed !== onDesk?.id) {
    setFollowed(onDesk?.id);
    if (onDesk) setSel(onDesk.id);
  }
  const picked = onDesk ?? entries.find((e) => e.id === sel) ?? entries[0];
  const desk = onDesk !== undefined;
  /** What moves on the desktop is no dance: the controls of one are not for it. */
  const other = run !== null && !entries.some((e) => e.id === run.id);
  const controlDesk = (c: PlayControl) => void (other || getBridge().avatar.controlAction(c).catch(() => {}));
  showing.current = picked?.id;
  const faulty = picked ? why(picked) : null;
  const playable = picked != null && faulty == null;
  const loop = dances.state?.loop ?? 'all';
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
  const controlStage = (c: PlayControl) =>
    void getBridge().avatar.preview.control(c).catch((e: unknown) => {
      toast(t('page.previewControlFailed', { reason: shellReason(e) }), { severity: 'danger' });
    });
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
  const sound = useSound(picked?.id, (c) => (desk ? controlDesk(c) : controlStage(c)), async (anew, part) => {
    if (anew) replay(part);
    return refresh();
  });
  const placed = picked && sound.of(picked);
  endsAt.current = placed?.trim?.to ?? Infinity;
  const failed = (key: 'inspector.offsetFailed' | 'page.stopFailed') => (e: unknown) => void toast(t(key, { reason: shellReason(e) }), { severity: 'danger' });
  // What the user asked for until it is saved.
  const [asked, setAsked] = useState<number | null>(null);
  const speeds = useRef(0);
  /** Ends once the speed, the mode and the timer set last are saved: a play has them. */
  const asking = useRef<Promise<unknown>>(Promise.resolve());
  // A dance played alone, from the ring, has its own.
  const alone = run !== null && run.id === onDesk?.id && dances.state?.now === null;
  const speed = asked ?? (alone ? run.rate : dances.state?.speed) ?? 1;
  const setSpeed = (v: number) => {
    const mine = (speeds.current += 1);
    setAsked(v);
    if (desk) controlDesk({ op: 'rate', rate: v });
    asking.current = dances.change({ op: 'speed', speed: v }).catch(failed('inspector.offsetFailed')).then(() => speeds.current === mine && setAsked(null));
  };
  useEffect(() => controlStage({ op: 'rate', rate: speed }), [speed]);
  const setLoop = (to: DanceLoop) => {
    // The stage loads again to play in a loop, or out of one.
    if ((to === 'one') !== (loop === 'one')) goBack();
    asking.current = dances.change({ op: 'loop', loop: to }).catch(failed('inspector.offsetFailed'));
  };
  /** On the stage, from its start. */
  const preview = (id: string) => {
    const e = entries.find((x) => x.id === id);
    again.current = { action: id, t: (e && sound.of(e).trim?.from) ?? 0, duration: 0, playing: true };
    setSel(id);
    setSeen(mmdImport.note);
    setRequest((r) => r + 1);
  };
  const can = entries.filter((e) => why(e) == null).map((e) => e.id);
  const able = new Set(can), queued = (dances.state?.queue ?? []).filter((id) => able.has(id));
  // What the stage goes through: the queue, or the library while the queue has nothing she can play.
  const order = queued.length > 0 ? queued : can;
  /** Shuffled, those already gone through in this round. */
  const round = useRef<string[]>([]);
  const step = (by: -1 | 1) => {
    if (desk) return void getBridge().dances.skip(by).catch(playFailed);
    const at = order.indexOf(picked?.id ?? '');
    let to = order[at < 0 ? (by === 1 ? 0 : order.length - 1) : (at + by + order.length) % order.length];
    if (loop === 'shuffle' && by === -1) to = round.current.pop() ?? to;
    else if (loop === 'shuffle' && picked) {
      round.current.push(picked.id);
      let left = order.filter((id) => !round.current.includes(id));
      if (left.length === 0) {
        round.current = [];
        left = order.filter((id) => id !== picked.id);
      }
      to = left[Math.floor(Math.random() * left.length)] ?? to;
    }
    if (to !== undefined) preview(to);
  };
  ended.current = () => {
    if (loop === 'all' || loop === 'shuffle' || (loop === 'off' && picked?.id !== order.at(-1))) step(1);
  };
  const playFailed = (e: unknown) => {
    const code = bridgeFailure(e).code ?? '';
    if (code === 'plugin_off') return toast(offReason('dance'), { severity: 'warning' });
    if (!playStopped(code)) toast(PLAY_REFUSED[code] ?? t('page.playFailed'), { severity: playRefusedSeverity(code) });
  };
  // Not to go on, or to start late, under the desktop's or once that stops.
  const giveWay = () => {
    again.current = null;
    if (heard.current?.playing) controlStage({ op: 'pause' });
  };
  useEffect(() => {
    if (!desk) return;
    giveWay();
    begun.current = undefined;
  }, [desk]);
  // Her renderer may not take one: this page asked for it, or another window did.
  const refusal = dances.state?.refused;
  // Undefined until the first read, whose refusal is of before.
  const told = useRef(refusal);
  useEffect(() => {
    if (refusal === undefined) return;
    if (refusal && told.current !== undefined && told.current?.id !== refusal.id && !document.hidden) playFailed({ code: refusal.reason });
    told.current = refusal;
  }, [refusal === undefined, refusal?.id, refusal?.reason]);
  // Another window imported, changed or removed a dance.
  const version = dances.state?.library;
  const read = useRef(version);
  useEffect(() => {
    if (read.current !== undefined && version !== undefined && read.current !== version) void refresh();
    read.current = version;
  }, [version]);
  const plays = useRef(0);
  // 停止, another character and 舞蹈 turned off end a play still waiting for a save.
  useEffect(() => void (plays.current += 1), [current, dance]);
  const play = (o: DancesPlay) => {
    const mine = (plays.current += 1);
    giveWay();
    void Promise.all([sound.saved(), asking.current]).then(() => (mine === plays.current ? getBridge().dances.play(o) : null)).then(
      (r) => {
        if (r && !r.ok) toast(t(r.reason === 'empty' ? 'deck.empty' : 'page.playFailed'), { severity: 'danger' });
      },
      playFailed,
    );
  };
  const stop = () => {
    plays.current += 1;
    void getBridge().dances.stop().catch(failed('page.stopFailed'));
  };
  const option = async (id: string, o: Pick<MmdMedia, 'useCamera' | 'footIk'>) => {
    setSaving(true);
    await sound.saved();
    const reason = await refused(getBridge().mmd.setMedia(id, o));
    if (reason !== null) toast(t('inspector.offsetFailed', { reason }), { severity: 'danger' });
    // The stage takes the camera up as it plays.
    else if (staged.current === id && o.footIk !== undefined) replay();
    setSaving(false);
    await refresh();
  };
  /** The dance on the stage. */
  const staged = useRef<string>(undefined);
  staged.current = desk ? undefined : picked?.id;

  const status: StatusLine | null =
    mmdImport.running || importing.running
      ? { kind: 'import', title: importing.title, stage: importStageLabel(importing.stage), done: importing.done ?? 0, total: importing.total ?? 0, fraction: importing.fraction,
          stop: importing.kind === 'mmd' && importing.total ? { stopping: mmdImport.stopping, onStop: mmdImport.stop } : null }
      : mmdImport.note && mmdImport.note !== seen
        ? { kind: 'note', ...mmdImport.note }
        : null;
  const importLabel = t(mmdImport.running ? 'page.importBusy' : 'page.importMmd');
  // An empty library has nothing to play: importing is then the screen's one primary action, in the library's middle.
  const importKey = (primary: boolean) =>
    bridge.capabilities.filesOrFolderPicker || importOff != null ? (
      <Btn
        variant={primary ? 'primary' : 'secondary'}
        size={primary ? 'lg' : 'sm'}
        {...(!primary && { icon: 'plus' as const })}
        tail={primary && 'chev'}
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
  const cannot = picked && faulty != null ? t('page.notPlayable', { title: picked.title, why: faulty }) : null;
  const withDeck = dance && entries.length > 0;
  const [zoomed, setZoomed] = useState(false);
  const here = useRef<() => number | null>(() => null);
  const view = useRef<(to: [turn: number, tilt: number] | null) => void>(() => {});
  const besides = order.some((id) => id !== picked?.id);

  return (
    <div ref={opRef} className={`${opStyles.op} ${styles.sized} ${styles.page}`} data-page="mmd" data-view="mmd" data-foot={withDeck ? (zoomed ? 'tall' : 'low') : undefined}>
      {shell.ground && createPortal(<Backdrop deck={withDeck} />, shell.ground)}
      <ReadIssue shell q={list} what={t('reads.library')} />
      {/* The stage says that the dance is being made, which this read waits for too. */}
      {(!picked || bakes[picked.id] === undefined) && <ReadIssue shell q={detailQ} what={t('reads.detail')} />}
      <PageHeaderSlot
        themed
        right={framed && <span className={styles.top} />}
        tabs={<HeadStrip roster={roster ?? NO_ROSTER} current={current} pending={shell.pending} offline={offline} importing={mmdImport.running || importing.running} onPick={shell.onPick} onImport={shell.onImport} />}
      />
      <SettingsOverlays model={settings} />
      {(roster || !rosterQ.isError) && (
        <>
          {framed && <div className={styles.frame} />}
          <Stage
              character={current}
              action={playable && !desk ? picked.id : undefined}
              making={picked ? (bakes[picked.id] ?? null) : null}
              request={request}
              onLive={() => {
                const now = `${current} ${picked?.id}`, from = placed?.trim?.from;
                // A dance's first load stands at the file's start.
                if (playable && begun.current !== now) {
                  begun.current = now;
                  if (from) again.current ??= { action: picked.id, t: from, duration: 0, playing: false };
                }
                const at = again.current;
                // The user may have picked another dance before this runs: its place waits for its own load.
                if (at === null || at.action !== picked?.id) return;
                again.current = null;
                heard.current = at;
                controlStage({ op: 'seek', at: at.t });
                if (at.playing) controlStage({ op: 'resume' });
              }}
              loop={loop === 'one'}
              blocked={offline || switching}
              why={ch ? (offline ? t('page.processDown') : switching ? t('page.switching') : null) : null}
              desk={desk}
              view={view}
              stageError={stageError}
              lyrics={placed?.lyrics?.shown && detailQ.data?.lyrics ? { words: detailQ.data.lyrics, offsetS: (placed.bgm?.offsetS ?? 0) + placed.lyrics.offsetS, rate: speed } : null}
              failure={failedSwitch ? { text: t('page.switchFailed', { name: failedSwitch.target.name, reason: failedSwitch.reason }), onRetry: shell.onRetry, onDismiss: shell.onDismiss } : null}
            />
          <section className={styles.list} data-pane="mmd" aria-label={t('page.libraryAria')}>
            {!dance ? (
              <PowerState state="off" mode="block" title={t('plugins:dance')} reason={offReason('dance')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate(switchRoute('dance')) }}>
                {null}
              </PowerState>
            ) : noCharacter ? (
              <p className={styles.why}>{noCharacter}</p>
            ) : (
              <Shelf
                ref={shelf}
                entries={ch ? list.data : undefined}
                current={current}
                dances={dances}
                shown={picked?.id}
                playing={desk ? run !== null && run.id === picked?.id && !run.paused : moving === picked?.id}
                desk={desk}
                playOff={playOff}
                editOff={editOff}
                importKey={importKey(false)}
                importFirst={importKey(true)}
                status={status && <Status line={status} />}
                onPreview={preview}
                onPlay={play}
                onOption={(id, o) => void option(id, o)}
                onRename={(e) => setEdit({ kind: 'rename', id: e.id, title: e.title })}
                // The list may not have the last change yet.
                onMedia={(e) => {
                  const at = sound.of(e);
                  setMedia({ ...e, bgm: e.bgm && { ...e.bgm, ...at.bgm }, vocal: e.vocal && { ...e.vocal, ...at.vocal }, lyrics: e.lyrics && { ...e.lyrics, ...at.lyrics } });
                }}
                onRemove={setRemoving}
                offsets={(e) => <Offsets entry={e} sound={sound} editOff={editOff} here={e.id === picked?.id && e.id === (desk ? run?.id : stands) ? () => here.current() : null} />}
              />
            )}
          </section>
          {withDeck && (
            <Deck
              entry={picked}
              detail={detailQ.data ?? null}
              previewing={playable && !desk}
              onPreview={controlStage}
              desk={desk}
              off={playOff ?? cannot}
              loop={loop}
              onLoop={setLoop}
              speed={speed}
              onSpeed={setSpeed}
              volume={native ? { value: Number(native.saved.danceVolume ?? 1), onChange: (v) => settings.save({ danceVolume: v }, t('features:character.transport.volume')) } : null}
              place={track}
              sides={desk ? (dances.state?.sides ?? { previous: false, next: false }) : { previous: besides, next: besides }}
              placed={placed}
              onPlaced={(to) => picked && sound.set(picked, { ...sound.of(picked), ...to })}
              editOff={editOff}
              queue={dances.state}
              onQueue={(c) => void (asking.current = dances.change(c).catch(failed('inspector.offsetFailed')))}
              onView={(to) => view.current(to)}
              here={here}
              onZoomed={setZoomed}
              onStep={step}
              onFind={() => shelf.current?.find()}
              onPlay={() => play(shelf.current?.playOf() ?? (queued.includes(picked!.id) ? { start: picked!.id } : { ids: can, from: 'all', start: picked!.id }))}
              onStop={stop}
            />
          )}
        </>
      )}
      <Rail value="mmd" onGo={goTo} />
      {edit && <MotionEditDialog edit={edit} removeNote={t('page.removeNote')} onEdit={setEdit} library={{ rename, remove: () => {} }} />}
      {removing && (
        <Confirm
          danger
          tail="del"
          title={t('page.removeTitle', { count: removing.length })}
          list={removing.length > NAMED ? [] : removing.map((e) => e.title)}
          note={t('page.removeNote')}
          confirmLabel={t('common:actions.delete')}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void remove(removing);
          }}
        />
      )}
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
  /** Turns the picture to a side of her; null puts it back. */
  view: { current: (to: [turn: number, tilt: number] | null) => void };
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
  p.view.current = (to) => !p.desk && (to ? inspect.look(...to) : inspect.reset());
  const why = p.why ?? (p.action && preview.phase === 'failed' && preview.failure.code === 'plugin_off' ? offReason('dance') : null);
  const failed = !why && preview.phase === 'failed' ? preview.message : null;
  const making = p.making != null ? t('page.making') : null;
  return (
    <div ref={setEl} className={styles.stage} data-preview-stage="" data-live={preview.phase === 'live' || undefined}>
      {on && <div ref={setGrip} className={styles.grip} data-inspect="" />}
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
