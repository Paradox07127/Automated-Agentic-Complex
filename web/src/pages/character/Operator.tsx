import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
  /** The avatar process's cause while she is not running; null when none was named. */
  avatarFailure?: Failure | null;
  /** `avatar.actions()`; null while loading or when it failed (`motionsError`). */
  actions: AvatarAction[] | null;
  motionsError: string | null;
  onRetryMotions: () => void;
  /** 「导入动作」 on the 导入 pane. */
  motionImport: MotionImport;
  /** Imported and generated motions: the format tag, 改名 and 删除 in the 动作库. */
  library: MotionLibrary;
  /** The import window from 角色管理; `folder` picks a folder where the picker cannot take both. */
  onImportPackage: (folder?: boolean) => void;
  /** The picker of `onImportPackage` is open. */
  importPicking?: 'files' | 'folder' | null;
  /** 重做 of a character made from the user's own model. */
  onRebuild?: (c: CharacterProfile) => void;
  /** `character.removePackage` from 角色管理, one or several after the page's one confirm. */
  onRemovePackage: (cs: CharacterProfile[]) => void;
  /** The roster is read again after an uninstall found it changed: no uninstall until it is read. */
  rereading?: boolean;
  /** `character.exportPackage` from 角色管理. */
  onExportPackage: (c: CharacterProfile) => void;
  /** 总览 or a detail pane; absent opens 动作. */
  pane?: Pane;
  /** A link's motion (`?row=`, an action id): selected and scrolled to when the page opens. */
  motionRow?: string;
  /** A link's 设定 fields (`?edit=`, `?more=`): the one open to type in and the one whose ··· menu is open. */
  personaOpen?: PersonaOpen;
  /** A link's motion tab (`?view=generate|switches`): opened when the page opens and when a new link lands; with `?row=`, 开关 selects that motion's row. */
  motionView?: 'generate' | 'switches';
  /** A link's 语音 tab (`?tab=cfg`): 声线 when the pane opens. */
  voiceTab?: 'cfg';
  charState: CharacterState | null;
  /** Unsaved switches a demo opens with. */
  seed?: Record<string, boolean>;
  /** Motion a demo shows as playing on the desktop. */
  playing?: string | null;
  toast: Toast;
  /** The page's confirm: MMD, which unmounts this, asks before unsaved switches are dropped. */
  ask: (spec: ConfirmSpec) => void;
  /** Gets what asks before unsaved switches are dropped, then leaves by `go`. */
  leaveRef?: Ref<(go: () => void) => void>;
  /** Grows with each import into her: the mod switches are read again. */
  imported?: number;
  /** A switch runs, the page's own or one from the tray or menu bar. */
  switching: boolean;
  /** Gets the drawn scene's deck and compact layout, for the room under it. */
  onScene?: (s: SceneReport) => void;
}

export type Pane = 'overview' | 'manage' | 'motion' | 'look' | 'import' | 'voice' | 'persona';

/** The 动作 pane's own tabs: 动作库, 开关, 表情, 生成. */
type MotionTab = 'motion' | 'switches' | 'expression' | 'generate';

const PANES: readonly Pane[] = ['overview', 'manage', 'motion', 'look', 'import', 'voice', 'persona'];

export const isPane = (v: string | null): v is Pane => PANES.some((x) => x === v);

const NO_ACTIONS: AvatarAction[] = [];

/** 角色页：训练场上的实机舞台，每页顶上一排头像、最右竖栏。总览是名字块和舞台；外观 / 动作 / 声线没有名字块，舞台在左，右边是按页取宽的面板。 */
export function Operator(p: OperatorProps) {
  const { t } = useTranslation(['character', 'common']);
  const actions = p.actions ?? NO_ACTIONS;
  // `mmd_` dances belong to the shared MMD library, not to her own actions.
  const groups = useMemo(() => groupMotions(actions.filter((a) => !a.id.startsWith('mmd_'))), [actions]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const [sel, setSel] = useState(p.motionRow ?? '');
  // A new link (`?row=`) while the table stays open selects its motion too.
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
  const canLoop = getBridge().capabilities.actionLoop === true;
  const canAvatar = getBridge().capabilities.avatar;
  const [loopPick, setLoop] = useState(false);
  const loop = canLoop && loopPick;
  // Only a click on a row plays a motion in the live preview; a new character starts on her idle.
  const [previewAction, setPreviewAction] = useState<{
    character: string;
    id: string;
    request: number;
  }>();
  const previewRequest = useRef(0);
  // 生成's pick for 桌面预览, the character's own; `herPlays` counts the desktop plays, after each the list reads again.
  const [herPick, setHerPick] = useState<{ character: string; id: string; seconds: number; prompt: string } | null>(null);
  const [herPlays, setHerPlays] = useState(0);
  // A loop draws no progress line on the deck: only its player follows her reports.
  const looping = useRef(false);
  const transport = useActionTransport(p.toast, looping);
  const m = useMotions({
    character: p.current,
    actions,
    toast: p.toast,
    ...(p.seed ? { seed: p.seed } : {}),
    playing: p.playing ?? null,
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
  // The expression on the preview belongs to the character it was picked on.
  const [facial, setFacial] = useState<{ character: string; id: string | null }>({ character: p.current, id: null });
  const playingFacial = facial.character === p.current ? facial.id : null;
  // The shell holds the face across a hide; the page that showed the rows lit lets it go when it goes.
  const held = useRef(false);
  held.current = facial.id != null;
  useEffect(() => () => void (held.current && getBridge().avatar.preview.facial(null).catch(failed(t('expressions.stop'), p.toast))), []);
  // 导入 (motions) sits under 动作.
  const at: RailItem = pane === 'overview' || pane === 'manage' ? 'overview' : pane === 'persona' ? 'persona' : pane === 'look' ? 'look' : pane === 'voice' ? 'voice' : 'motion';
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
  /** True once she has it on; `quiet` leaves the news to the import's own toast. */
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
  // A new appearance is put on at once; one with mod switches opens on them once she has it on.
  const outfit = useOutfitImport(p.toast, p.current, (a, owns) =>
    Promise.all([wear(a, true), modTable.reload()]).then(([worn, looks]) => {
      if (!worn || !Object.hasOwn(looks, a.id) || !owns() || importedFrom.current !== place.current) return;
      setLookTab('mod');
      go({ pane: 'look' });
    }),
  );
  const [bare, setBare] = useState(false);
  const opRef = useRef<HTMLDivElement>(null);
  // A narrow scene draws the panel as a drawer over the stage (OperatorPart1.css): the lit rail cell opens and closes it.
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
  const oneSpeed = motion != null && motion.media == null && (p.library.byId[motion.id]?.hasBgm ?? false);
  const appearances = ch?.appearances ?? [];
  const lookRow = appearances.find((l) => l.id === look.id) ?? appearances[0];
  const lookId = lookRow?.id ?? '';
  const { layers, setLayer, showAll } = useLayers(ch, p.current, p.toast);

  // 角色管理 is 总览's: the same stage, the list over the room where the name block stands.
  const manage = pane === 'manage';
  const mode: StageMode = pane === 'overview' || manage ? 'overview' : 'detail';
  const overview = mode === 'overview';
  // Only 总览 has 只看模型 (a detail pane has nothing but the panel to hide).
  const isBare = bare && pane === 'overview';
  const panel = overview ? undefined : 'wide';
  // 设定 and 语音 are the game's file pages: her name plate stands at the lower left.
  const plate = pane === 'persona' || pane === 'voice';
  // Read while shown; null without one or while the read fails, which a read of her data or agentd's return reads again.
  // The binding key is the 声线 pane's: its import and save read it again.
  const voice = useQuery({ queryKey: ['character', 'voice', p.current, 'binding'], queryFn: () => readVoiceBinding(p.current), enabled: (overview || plate) && p.current !== '' }).data ?? null;
  const profile = useQuery({ queryKey: ['character', 'profile', p.current], queryFn: () => get<PackageProfile>(`/characters/${seg(p.current)}/profile`), enabled: overview && p.current !== '' }).data ?? null;
  const mods = Object.hasOwn(modTable.looks, lookId) ? modTable.looks[lookId] : undefined;
  // A failed read keeps 模组设置, which then says so.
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
  // 动作库 always has its action bar; 生成 once one of her motions is picked; another detail page in 开发者模式 only while switches
  // wait to be saved (总览 has no room). Outside 开发者模式 a switch saves as it flips: no 保存 / 撤销.
  const deck = mode === 'detail' && (her != null || (pane === 'motion' && motionTab === 'motion') || (dev && changes.length > 0));
  const play = m.play;
  const saves = { offline: p.offline, lock: switching ? t('shared.switchLock') : null, changes: unsaved, saving: m.saving, onUndo: m.undo, onSave: m.save };
  const leave = (go: () => void, note: 'operator.leave.note' | 'operator.leave.toFeatures' = 'operator.leave.note') => {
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
  // 导入's page lights 动作库, the list its key stands beside.
  const tab = at === 'look' && pane === 'look' ? lt : pane === 'motion' ? motionTab : pane === 'import' ? 'motion' : pane;
  // 导入 is a key beside its list now, not a tab.
  const openImport = () => go({ pane: 'import' });
  const onTab = (id: string) => {
    if (at === 'look') {
      setLookTab(id as LookTab);
      if (pane !== 'look') go({ pane: 'look' });
    } else {
      setMotionTab(id as MotionTab);
      // A link's `?view=` goes with the user's own pick, so the same link opens its tab again.
      if (pane !== 'motion' || p.motionView) go({ pane: 'motion' });
    }
  };

  // 动作编排 opens over the whole page (Page.tsx) and needs the avatar host: unsaved switches would go with this one.
  const openChain = () => {
    const open = () => go({ pane: 'chain' });
    if (unsaved.length === 0) open();
    else p.ask({ title: t('operator.leave.title'), note: t('operator.leave.toChain', { count: unsaved.length }), danger: true, confirmLabel: t('operator.leave.confirm'), onConfirm: open });
  };
  const chain = pane === 'motion';
  // The tab bar leaves the 动作编排 key's width at its right end (Operator.module.css).
  const chainRef = useRef<HTMLDivElement>(null);
  const [chainW, setChainW] = useState(0);
  // 「删除所选」 in 多选: after the page's confirm, one remove after another (each restarts her), then the lists read again.
  const qc = useQueryClient();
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
      p.library.refetch();
      p.onRetryMotions();
      void qc.invalidateQueries({ queryKey: ['character', 'motion-graph'] });
      void qc.invalidateQueries({ queryKey: ['character', 'motion-groups'] });
    };
    const start = () => void run();
    p.ask({ title: t('motionTable.removeAsk.title', { count: ids.length }), note: t('importPane.removeNote'), danger: true, confirmLabel: t('motionTable.removeAsk.confirm'), onConfirm: start });
  };
  const library = removing ? { ...p.library, busy: true } : p.library;

  // Without an avatar host 动作表, 编排 and 导入 stay under 未接入; 导入 also while she is not running.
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
  const table = p.motionsError ? (
    <ErrBar message={t('operator.readFailed', { error: p.motionsError })} onRetry={p.onRetryMotions} />
  ) : p.actions == null ? (
    <Skel rows={8} />
  ) : (
    <MotionTable
      groups={groups}
      sel={motion?.id ?? ''}
      {...(p.motionRow ? { reveal: p.motionRow } : {})}
      onSel={(id) => {
        setSel(id);
        const a = actions.find((x) => x.id === id);
        setPreviewAction(a && a.playable !== false && !a.missing ? { character: p.current, id, request: ++previewRequest.current } : undefined);
      }}
      offline={p.offline}
      lock={switching}
      library={library}
      onImport={openImport}
      onRemove={removeMotions}
    />
  );
  const switchRows = p.motionsError ? (
    <ErrBar message={t('operator.readFailed', { error: p.motionsError })} onRetry={p.onRetryMotions} />
  ) : p.actions == null ? (
    <Skel rows={8} />
  ) : (
    <MotionSwitches groups={groups} value={m.value} changed={m.changed} onToggle={dev ? m.toggle : m.apply} offline={p.offline} lock={switching} sel={p.motionView === 'switches' ? p.motionRow : undefined} />
  );

  // What the section draws besides the stage and the rail; the sequencer keeps the leaving one until its out clip and the wait end.
  const view = useSectionSwitch(
    at,
    {
      mode,
      panel,
      deck,
      status: !deck ? null : onGenerate ? deckLine(herWhy, herBlocked, null, false) : deckLine(why, blocked, play, oneSpeed),
      right: overview ? null : pane === 'voice' ? (
        <VoicePane character={p.current} toast={p.toast} {...(p.voiceTab ? { tab: p.voiceTab } : {})} />
      ) : pane === 'persona' ? (
        <PersonaPane character={p.current} toast={p.toast} {...(p.personaOpen ? { open: p.personaOpen } : {})} />
      ) : (
        <Panel tabs={tabs} value={tab} onTab={onTab} onReselect={pane === 'import' ? onTab : undefined} pane={pane}>
          {pane === 'motion' && (
            // Stays mounted, hidden, under the pane's other tabs: a return to 动作表 does not build every row again.
            <section className={styles.motions} aria-label={t('operator.tab.library')} hidden={!(pane === 'motion' && motionTab === 'motion')}>
              {unlinked(noAvatar, table)}
            </section>
          )}
          {pane === 'motion' && motionTab === 'switches' ? (
            <section className={styles.motions} aria-label={t('operator.switches')}>
              {unlinked(noAvatar, switchRows)}
            </section>
          ) : pane === 'motion' && motionTab === 'expression' ? (
            <section className={styles.motions} aria-label={t('common:nav.expressions')}>
              {unlinked(
                noAvatar,
                <ExpressionList character={p.current} playing={playingFacial} onPlaying={(id) => setFacial({ character: p.current, id })} toast={p.toast} />,
              )}
            </section>
          ) : pane === 'motion' && motionTab === 'generate' ? (
            <section className={styles.motions} aria-label={t('operator.generate')}>
              {unlinked(
                noAvatar,
                <GenerateTry
                  character={p.current}
                  toast={p.toast}
                  stamp={herPlays}
                  selected={her?.id ?? null}
                  onSelect={(x) => setHerPick(x && { character: p.current, ...x })}
                />,
              )}
            </section>
          ) : pane === 'motion' ? null : pane === 'look' ? (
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
          hidden={look.visible === false}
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
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    ro?.observe(el);
    return () => ro?.disconnect();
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
          <ChainKey label={t('operator.tab.chain')} onClick={openChain} disabledReason={canAvatar ? undefined : t('operator.noAvatar.dev')} />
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

/** The page before the catalog arrives: the same scene, an empty stage. */
export function OperatorSkel() {
  return (
    <div className={styles.op} data-view="operator" data-mode="overview" data-theme="light">
      <div className={styles.mid} data-character-preview="">
        <StageSkel />
      </div>
    </div>
  );
}
