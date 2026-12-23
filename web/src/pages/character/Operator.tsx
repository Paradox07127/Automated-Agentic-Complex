import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionSpeed, type AvatarAction, type CharacterEntry } from '../../bridge';
import { get, readVoiceBinding, seg } from '../../bridge/agentd';
import { unloadable, type PackageProfile } from './NameBlock';
import { bridgeFailure, type Failure } from '../../domain/errorText';
import type { CharacterProfile, CharacterState } from '../../domain';
import { useDevMode } from '../../shell/devMode';
import { FullWindow, PageHeaderSlot } from '../../shell/headerSlot';
import { navigate, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { ErrBar, Skel } from '../../ui';
import { ChainKey, FilePlate, PowerState, type GameTab } from '../../ui/game';
import { useCharEntrance, useDrawer, useSwitchFade } from './charMotion';
import { Commit } from './Commit';
import type { ConfirmSpec, Toast } from '../../shell/feedback';
import { CharKeys, HeadStrip, packBusy } from './HeadStrip';
import { ImportPane } from './ImportPane';
import { doing, motionImportReason } from '../../features/character/labels';
import { ExpressionList } from './ExpressionList';
import { GenerateTry } from './GenerateTry';
import { LookPane, useModTable, type LookTab } from './LookPane';
import { Manage } from './Manage';
import { MotionSwitches, MotionTable } from './MotionTable';
import { Panel } from './Panel';
import { PersonaPane, type PersonaOpen } from './PersonaPane';
import { Rail, type RailItem } from './Rail';
import { failed, firstPick, useSceneReport, type SceneReport } from './operatorScene';
import { herMotionReason, playHerMotion } from './api';
import { GO, go } from './Side';
import { Stage, StageSkel, type StageMode } from './Stage';
import { VoicePane } from './VoicePane';
import { Transport, useActionTransport } from '../../features/character/Transport';
import { blockedReason, deckLine, groupMotions, useMotions } from './useMotions';
import type { MotionImport } from './useMotionImport';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import { useImportState } from '../../features/character/useImportState';
import { useLayers } from './useLayers';
import { useLook, useRosterFollowsLook } from './useLook';
import { useOutfitImport } from './useOutfitImport';
import { useSectionSwitch } from './useSectionSwitch';
import type { SwitchState } from './useSwitch';
import styles from './Operator.module.css';
import plateStyles from './NamePlate.module.css';

export interface OperatorProps {
  roster: CharacterEntry[];
  current: string;
  sw: {
    state: SwitchState;
    request: (c: CharacterProfile) => void;
    retry: () => void;
    dismiss: () => void;
  };
  offline: boolean;
  backoff: number | null;
  onRestart: () => void;
  avatarFailure?: Failure | null;
  /** `avatar.actions()`; null while loading or when it failed (`motionsError`). */
  actions: AvatarAction[] | null;
  motionsError: string | null;
  onRetryMotions: () => void;
  onMotionsChanged: () => void;
  motionImport: MotionImport;
  library: MotionLibrary;
  /** The import window from 角色管理; `folder` picks a folder where the picker cannot take both. */
  onImportPackage: (folder?: boolean) => void;
  importPicking: 'files' | 'folder' | null;
  onRebuild: (c: CharacterProfile) => void;
  onRemovePackage: (cs: CharacterProfile[]) => void;
  rereading?: boolean;
  onExportPackage: (c: CharacterProfile) => void;
  pane?: Pane;
  motionRow?: string;
  personaOpen?: PersonaOpen;
  motionView?: 'generate' | 'switches';
  voiceTab?: 'cfg';
  charState: CharacterState | null;
  seed?: Record<string, boolean> | undefined;
  playing?: string | undefined;
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
  leaveRef?: Ref<(go: () => void) => void>;
  imported?: number;
  switching: boolean;
  onScene?: (s: SceneReport) => void;
}

const PANES = ['overview', 'manage', 'motion', 'look', 'import', 'voice', 'persona'] as const;
export type Pane = (typeof PANES)[number];
export const isPane = (v: string | null): v is Pane => PANES.some((x) => x === v);

type MotionTab = 'motion' | 'switches' | 'expression' | 'generate';

const NO_ACTIONS: AvatarAction[] = [];

export function Operator(p: OperatorProps) {
  const { t } = useTranslation(['character', 'common']);
  const actions = p.actions ?? NO_ACTIONS;
  // `mmd_` dances belong to the shared MMD library, not to her own actions.
  const groups = useMemo(() => groupMotions(actions.filter((a) => !a.id.startsWith('mmd_'))), [actions]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const [sel, setSel] = useState(p.motionRow ?? '');
  const [landed, setLanded] = useState(p.motionRow);
  const [motionTab, setMotionTab] = useState<MotionTab>(p.motionView ?? 'motion');
  const [viewLanded, setViewLanded] = useState(p.motionView);
  if (p.motionView !== viewLanded) {
    setViewLanded(p.motionView);
    if (p.motionView) setMotionTab(p.motionView);
  }
  if (p.motionRow !== landed) {
    setLanded(p.motionRow);
    if (p.motionRow) {
      setSel(p.motionRow);
      if (!p.motionView) setMotionTab('motion');
    }
  }
  const [speed, setSpeed] = useState('1');
  const canLoop = getBridge().capabilities.actionLoop;
  const canAvatar = getBridge().capabilities.avatar;
  const [loopPick, setLoop] = useState(false);
  const loop = canLoop && loopPick;
  // Only a click on a row plays a motion in the live preview; a new character starts on her idle.
  const [previewAction, setPreviewAction] = useState<{ character: string; id: string; request: number }>();
  const previewRequest = useRef(0);
  const [herPick, setHerPick] = useState<{ character: string; id: string; seconds: number; prompt: string } | null>(null);
  const [herPlays, setHerPlays] = useState(0);
  // A loop draws no progress line on the deck: only its player follows her reports.
  const looping = useRef(false);
  const transport = useActionTransport(p.toast, looping);
  const m = useMotions({
    character: p.current,
    actions,
    toast: p.toast,
    seed: p.seed,
    playing: p.playing,
    reported: transport.progress,
  });
  looping.current = m.play?.loop === true;
  const look = useLook();
  useRosterFollowsLook(look.id);
  const importState = useImportState();
  const dev = useDevMode();
  const plugins = usePlugins();
  const pane = p.pane ?? 'motion';
  const [lookTab, setLookTab] = useState<LookTab>('look');
  const [facial, setFacial] = useState<{ character: string; id: string | null }>({ character: p.current, id: null });
  const playingFacial = facial.character === p.current ? facial.id : null;
  // The shell holds the face across a hide; the page that showed the rows lit lets it go when it goes.
  const held = useRef(false);
  held.current = facial.id != null;
  useEffect(() => () => void (held.current && getBridge().avatar.preview.facial(null).catch(failed(t('expressions.stop'), p.toast))), []);
  const at: RailItem = pane === 'manage' ? 'overview' : pane === 'import' ? 'motion' : pane;
  const modTable = useModTable(p.current, at === 'look');
  const importsSeen = useRef(p.imported);
  useEffect(() => {
    if (importsSeen.current === p.imported) return;
    importsSeen.current = p.imported;
    void modTable.reload();
  }, [p.imported]);
  // An import opens 模组设置 only while the user is still where they started it.
  const place = useRef('');
  const importedFrom = useRef<string | null>(null);
  const wear = (l: { id: string; name: string }, quiet = false) =>
    getBridge()
      .avatar.setAppearance(l.id)
      .then(
        () => {
          look.setId(l.id);
          if (!quiet) p.toast(t('operator.wore', { name: l.name }));
          return true;
        },
        (e: unknown) => {
          failed(t('operator.wear'), p.toast)(e);
          return false;
        },
      );
  const outfit = useOutfitImport(p.toast, p.current, (a, owns) =>
    Promise.all([wear(a, true), modTable.reload()]).then(([worn, looks]) => {
      if (!worn || !Object.hasOwn(looks, a.id) || !owns() || importedFrom.current !== place.current) return;
      setLookTab('mod');
      go({ pane: 'look' });
    }),
  );
  const [bare, setBare] = useState(false);
  const opRef = useRef<HTMLDivElement>(null);
  const drawer = useDrawer(opRef);
  const midRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useCharEntrance(opRef, midRef, listRef);
  useSwitchFade(midRef, p.current);

  const ch = p.roster.find((c) => c.id === p.current);
  const pick = rows.find((r) => r.a.id === sel) ?? rows.find((r) => r.a.id === firstPick(rows.map((x) => x.a)));
  const motion = pick?.a;
  const switching = p.switching;
  const importing = importState.running || p.motionImport.running || outfit.state === 'busy';
  const why = blockedReason(motion, p.offline, switching);
  const blocked = why ?? (importing ? t('heads.importing') : m.previewing ? t('operator.requesting') : null);
  // A renderer that sends `media` retimes the BGM; without it BGM plays at 1× only.
  const oneSpeed = motion != null && motion.media == null && (p.library.byId[motion.id]?.hasBgm === true);
  const appearances = ch?.appearances ?? [];
  const lookRow = appearances.find((l) => l.id === look.id) ?? appearances[0];
  const lookId = lookRow?.id ?? '';
  const { layers, setLayer, showAll } = useLayers(ch, p.current, p.toast);

  const manage = pane === 'manage';
  const overview = at === 'overview';
  const mode: StageMode = overview ? 'overview' : 'detail';
  const isBare = bare && pane === 'overview';
  const plate = pane === 'persona' || pane === 'voice';
  // The binding key is the 声线 pane's: its import and save read it again.
  const voice = useQuery({ queryKey: ['character', 'voice', p.current, 'binding'], queryFn: () => readVoiceBinding(p.current), enabled: (overview || plate) && p.current !== '' }).data ?? null;
  const profile = useQuery({ queryKey: ['character', 'profile', p.current], queryFn: () => get<PackageProfile>(`/characters/${seg(p.current)}/profile`), enabled: overview && p.current !== '' }).data ?? null;
  const mods = Object.hasOwn(modTable.looks, lookId) ? modTable.looks[lookId] : undefined;
  const modTab = mods != null || modTable.failed != null;
  const lt = (lookTab === 'mod' && !modTab) || (lookTab === 'show' && layers.length === 0) ? 'look' : lookTab;
  place.current = `${at}/${pane}/${lt}`;
  const changes = rows.filter((r) => Object.hasOwn(m.changed, r.a.id)).map((r) => ({ label: r.a.label, on: m.changed[r.a.id] === true }));
  // Outside 开发者模式 a change is a switch still saving as it flipped: nothing to lose by leaving.
  const unsaved = dev ? changes : [];
  // A pick goes when the character or the tab changes: the bar never plays another character's motion.
  const onGenerate = pane === 'motion' && motionTab === 'generate';
  if (herPick && (herPick.character !== p.current || !onGenerate)) setHerPick(null);
  const her = onGenerate && herPick?.character === p.current ? herPick : null;
  const herWhy = p.offline ? t('shared.notRunning') : switching ? t('shared.switchLock') : her ? null : t('preview.noPick');
  const herBlocked = herWhy ?? (importing ? t('heads.importing') : null);
  // agentd plays her motions once at 1×: on 生成 the bar's speed and loop stay off.
  const herFailed = (reason: string) => p.toast(t('herMotions.failed.play', { reason }), { severity: 'danger' });
  const playHer = (id: string) =>
    void playHerMotion(id)
      .then(
        (r) => void (r.accepted || herFailed(herMotionReason(r.reason ?? ''))),
        (e: unknown) => herFailed(herMotionReason(e)),
      )
      .finally(() => setHerPlays((n) => n + 1));
  const deck = mode === 'detail' && (her != null || (pane === 'motion' && motionTab === 'motion') || (dev && changes.length > 0));
  const play = m.play;
  const saves = { offline: p.offline, lock: switching ? t('shared.switchLock') : null, changes: unsaved, saving: m.saving, onUndo: m.undo, onSave: m.save };
  const leave = (go: () => void, note: 'operator.leave.note' | 'operator.leave.toFeatures' | 'operator.leave.toChain' = 'operator.leave.note') => {
    if (unsaved.length === 0) return go();
    p.ask({
      title: t('operator.leave.title'),
      note: t(note, { count: unsaved.length }),
      danger: true,
      confirmLabel: t('operator.leave.confirm'),
      onConfirm: go,
    });
  };
  useImperativeHandle(p.leaveRef, () => (go: () => void) => leave(go));
  const toMmd = (to: NavTarget) => leave(() => navigate(to), to.page === 'features' ? 'operator.leave.toFeatures' : 'operator.leave.note');
  const asked = previewAction?.character === p.current ? previewAction : undefined;

  const tabs: GameTab[] =
    at === 'look'
      ? [
          { id: 'look', label: t('operator.tab.outfits'), icon: 'backpack_icon' },
          ...(layers.length > 0 ? [{ id: 'show', label: t('operator.tab.show'), icon: 'icon_hide' as const }] : []),
          ...(modTab ? [{ id: 'mod', label: t('operator.tab.mods'), icon: 'ui_main_menu_option_btn' as const }] : []),
        ]
      : [
          { id: 'motion', label: t('operator.tab.library'), icon: 'icon_profile_barbell' },
          { id: 'switches', label: t('operator.tab.switches'), icon: 'ui_main_menu_option_btn' },
          { id: 'expression', label: t('common:nav.expressions'), icon: 'icon_sns_chat_emoticon' },
          { id: 'generate', label: t('common:nav.generate'), icon: 'icon_explore', dormant: plugins.motion_generation ? undefined : offReason('motion_generation') },
        ];
  const tab = pane === 'look' ? lt : pane === 'motion' ? motionTab : pane === 'import' ? 'motion' : pane;
  const onTab = (id: string) => {
    if (at === 'look') setLookTab(id as LookTab);
    else {
      setMotionTab(id as MotionTab);
      // A link's `?view=` goes with the user's own pick, so the same link opens its tab again.
      if (pane !== 'motion' || p.motionView) go({ pane: 'motion' });
    }
  };

  const chain = pane === 'motion';
  const chainRef = useRef<HTMLDivElement>(null);
  const [chainW, setChainW] = useState(0);
  const [removing, setRemoving] = useState(false);
  const removeMotions = (ids: string[]) => {
    const character = p.current;
    const run = async () => {
      setRemoving(true);
      for (const id of ids) {
        const r = await getBridge()
          .character.removeMotion(character, id)
          .catch((e: unknown) => ({ ok: false as const, reason: bridgeFailure(e).code ?? '', detail: undefined }));
        if (!r.ok) {
          const title = p.library.byId[id]?.title ?? id;
          p.toast(t('motionTable.removeAsk.failed', { title, reason: motionImportReason(r.reason, r.detail) }), { severity: 'danger' });
          break;
        }
      }
      setRemoving(false);
      p.onMotionsChanged();
    };
    p.ask({ title: t('motionTable.removeAsk.title', { count: ids.length }), note: t('importPane.removeNote'), danger: true, confirmLabel: t('motionTable.removeAsk.confirm'), onConfirm: () => void run() });
  };
  const library = removing ? { ...p.library, busy: true } : p.library;

  const noAvatar = canAvatar ? null : t(dev ? 'operator.noAvatar.dev' : 'operator.noAvatar.user');
  // A hidden avatar owns no renderer process: showing her starts it, a restart does nothing.
  const hidden = look.visible === false;
  const wake = hidden
    ? { label: t('name.show'), onClick: () => void getBridge().avatar.setVisible(true).catch(failed(t('name.show'), p.toast)) }
    : { label: t('name.restart'), onClick: p.onRestart };
  const unlinked = (reason: string | null, node: ReactNode) =>
    reason == null ? node : (
      <PowerState state="unlinked" mode="block" title={t('stage.desk')} reason={reason} action={wake}>
        {node}
      </PowerState>
    );
  const unread = p.motionsError ? (
    <ErrBar message={t('operator.readFailed', { error: p.motionsError })} onRetry={p.onRetryMotions} />
  ) : (
    p.actions == null && <Skel rows={8} />
  );
  const table = unread || (
    <MotionTable
      groups={groups}
      sel={motion?.id ?? ''}
      reveal={p.motionRow}
      onSel={(id) => {
        setSel(id);
        const a = actions.find((x) => x.id === id);
        setPreviewAction(a && a.playable !== false && !a.missing ? { character: p.current, id, request: ++previewRequest.current } : undefined);
      }}
      offline={p.offline}
      lock={switching}
      library={library}
      onImport={() => go({ pane: 'import' })}
      onRemove={removeMotions}
    />
  );
  const switchRows = unread || (
    <MotionSwitches groups={groups} value={m.value} changed={m.changed} onToggle={dev ? m.toggle : m.apply} offline={p.offline} lock={switching} sel={p.motionView === 'switches' ? p.motionRow : undefined} />
  );

  const motionTabs: Record<Exclude<MotionTab, 'motion'>, { label: string; node: ReactNode }> = {
    switches: { label: t('operator.switches'), node: switchRows },
    expression: {
      label: t('common:nav.expressions'),
      node: <ExpressionList character={p.current} playing={playingFacial} onPlaying={(id) => setFacial({ character: p.current, id })} toast={p.toast} />,
    },
    generate: {
      label: t('operator.generate'),
      node: <GenerateTry character={p.current} toast={p.toast} stamp={herPlays} selected={her?.id ?? null} onSelect={(x) => setHerPick(x && { character: p.current, ...x })} />,
    },
  };

  const view = useSectionSwitch(
    at,
    {
      mode,
      panel: overview ? undefined : 'wide',
      deck,
      status: !deck ? null : onGenerate ? deckLine(herWhy, herBlocked, null, false) : deckLine(why, blocked, play, oneSpeed),
      right: overview ? null : pane === 'voice' ? (
        <VoicePane character={p.current} toast={p.toast} tab={p.voiceTab} />
      ) : pane === 'persona' ? (
        <PersonaPane character={p.current} toast={p.toast} open={p.personaOpen} />
      ) : (
        <Panel tabs={tabs} value={tab} onTab={onTab} onReselect={pane === 'import' ? onTab : undefined} pane={pane}>
          {pane === 'motion' && (
            // Stays mounted, hidden, under the pane's other tabs: a return to 动作表 does not build every row again.
            <section className={styles.motions} aria-label={t('operator.tab.library')} hidden={motionTab !== 'motion'}>
              {unlinked(noAvatar, table)}
            </section>
          )}
          {pane === 'motion' ? motionTab !== 'motion' && (
            <section className={styles.motions} aria-label={motionTabs[motionTab].label}>
              {unlinked(noAvatar, motionTabs[motionTab].node)}
            </section>
          ) : pane === 'look' ? (
            <LookPane
              tab={lt}
              character={p.current}
              appearances={appearances}
              lookId={lookId}
              onWear={(l) => void wear(l)}
              layers={layers}
              onLayer={setLayer}
              onShowAll={showAll}
              mods={mods}
              modsUnreadable={modTable.unreadable}
              modsFailed={modTable.failed}
              onRetryMods={() => void modTable.reload()}
              ro={p.offline ? t('commit.offline') : switching ? t('operator.switching') : null}
              outfit={{
                ...outfit,
                run: () => {
                  importedFrom.current = place.current;
                  outfit.run();
                },
              }}
              importing={importState}
              toast={p.toast}
              onMods={() => setLookTab('mod')}
            />
          ) : (
            unlinked(
              noAvatar ?? (p.offline ? t('operator.importPaused') : null),
              <ImportPane importing={importState} motionImport={p.motionImport} />,
            )
          )}
        </Panel>
      ),
      commit: deck && (onGenerate ? (
        <Commit
          {...saves}
          simple
          now={her?.prompt ?? null}
          speed="1"
          onSpeed={setSpeed}
          oneSpeed
          blocked={herBlocked}
          onPlay={() => her && playHer(her.id)}
          loop={false}
          onLoop={setLoop}
          canLoop={false}
          looping={m.play?.loop === true}
          onStop={() => void m.stop()}
          progress={null}
          clock={null}
        />
      ) : (
        <Commit
          {...saves}
          now={pane === 'motion' && motionTab === 'motion' ? (motion?.label ?? null) : null}
          speed={oneSpeed ? '1' : speed}
          onSpeed={setSpeed}
          oneSpeed={oneSpeed}
          blocked={blocked}
          hidden={hidden}
          onPlay={() => motion && void m.preview(motion, (oneSpeed ? 1 : Number(speed)) as ActionSpeed, loop)}
          loop={loop}
          onLoop={setLoop}
          canLoop={canLoop}
          looping={m.play?.loop === true}
          onStop={() => void m.stop()}
          progress={play && !play.loop ? play.progress : null}
          clock={play && !play.loop ? play.clock : null}
          transport={play && transport.progress?.id === play.id ? <Transport progress={transport.progress} onControl={transport.control} seeking={transport.seeking} /> : null}
        />
      )),
    },
    opRef,
  );
  useLayoutEffect(() => {
    const el = chainRef.current;
    if (!el) return;
    const fit = () => setChainW(el.offsetWidth);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
    // The key mounts only once the parts show (view.parts), which can come after the pane switch.
  }, [chain, view.parts]);
  const s = view.scene;
  useSceneReport(opRef, s.deck, p.onScene);
  const packageRun = importState.running && importState.kind === 'package' ? importState : null;
  const who = {
    roster: p.roster,
    current: p.current,
    // A switch from the tray has no target here: '' locks every head.
    pending: p.sw.state.phase === 'running' ? p.sw.state.target.id : switching ? '' : null,
    offline: p.offline,
    importing,
    rereading: p.rereading === true,
    onPick: p.sw.request,
  };
  const cantLoad = p.offline && !hidden ? unloadable(p.avatarFailure ?? null, ch) : null;

  return (
    <div
      ref={opRef}
      className={styles.op}
      data-view="operator"
      data-mode={s.mode}
      data-panel={s.panel}
      data-bare={isBare || undefined}
      data-deck={s.deck || undefined}
      data-chain={(view.parts && chain) || undefined}
      data-drawer={drawer.open ? undefined : 'closed'}
      data-theme="light"
      style={{ '--chain-w': `${chainW}px` } as CSSProperties}
    >
      <PageHeaderSlot
        tabs={<HeadStrip {...who} listRef={listRef} onImport={() => p.onImportPackage()} onExport={p.onExportPackage} onRemove={p.onRemovePackage} />}
      />
      {isBare && <FullWindow deco="page" />}
      {view.parts && s.mode === 'overview' && !manage && (
        <CharKeys {...who} onManage={() => go({ pane: 'manage' })} run={packageRun} bare={isBare} onBare={setBare} name={ch?.name} en={ch?.en} />
      )}
      {view.parts && s.mode === 'overview' && manage && (
        <Manage {...who} onBack={() => go({})} backoff={p.backoff} hidden={hidden} onRestart={wake.onClick} onImport={p.onImportPackage} picking={p.importPicking} onRebuild={p.onRebuild} onRemove={p.onRemovePackage} onExport={p.onExportPackage} run={packageRun} unloadable={cantLoad} />
      )}
      <div ref={midRef} className={styles.mid} data-character-preview="">
        <Stage
          mode={s.mode}
          status={s.status}
          deck={s.deck}
          name={s.mode === 'overview' && view.parts && !manage ? (ch?.name ?? '') : ''}
          en={ch?.en}
          active={ch?.active}
          voice={voice}
          facts={{ look: lookRow?.name, version: ch?.version, bytes: ch?.bytes, profile }}
          onPersona={() => go({ pane: 'persona' })}
          pack={{
            onExport: ch && !ch.origin ? () => p.onExportPackage(ch) : undefined,
            onRemove: ch ? () => p.onRemovePackage([ch]) : undefined,
            onHide: ch?.active && !hidden && !p.offline ? () => void getBridge().avatar.setVisible(false).catch(failed(t('name.hide'), p.toast)) : undefined,
            onManage: () => go({ pane: 'manage' }),
            busy: packBusy(who, t),
          }}
          activity={s.mode === 'overview' ? doing(p.charState?.activity ?? null) : null}
          offline={p.offline}
          backoff={p.backoff}
          hidden={hidden}
          onRestart={wake.onClick}
          unloadable={cantLoad && { failure: cantLoad, busy: packBusy(who, t), onReimport: () => p.onImportPackage() }}
          manage={manage}
          sw={p.sw.state}
          switching={switching}
          currentName={ch?.name ?? ''}
          onRetry={p.sw.retry}
          onDismiss={p.sw.dismiss}
          characterId={p.current}
          previewAction={asked?.id}
          previewRequest={asked?.request}
          previewAppearance={lookId}
          loop={loop}
          bare={isBare}
        />
      </div>
      {view.parts && plate && ch && (
        <div className={plateStyles.plate} data-nameplate-low="">
          <FilePlate name={ch.name} line={t('name.plateVoice', { label: t('name.voice'), voice: voice?.voiceId ?? t('voice.defaultProfile') })} />
        </div>
      )}
      {view.parts && s.right}
      {view.parts && chain && (
        <div ref={chainRef} className={styles.chain}>
          <ChainKey label={t('operator.tab.chain')} onClick={() => leave(() => go({ pane: 'chain' }), 'operator.leave.toChain')} disabledReason={canAvatar ? undefined : t('operator.noAvatar.dev')} />
        </div>
      )}
      <Rail
        value={at}
        sub={pane === 'import' || manage}
        unsaved={unsaved.length > 0}
        onGo={(item) => {
          drawer.show();
          GO[item]();
        }}
        onMmd={toMmd}
        onCurrent={drawer.toggle}
      />
      {view.parts && s.commit}
    </div>
  );
}

export function OperatorSkel() {
  return (
    <div className={styles.op} data-view="operator" data-mode="overview" data-theme="light">
      <div className={styles.mid} data-character-preview="">
        <StageSkel />
      </div>
    </div>
  );
}
