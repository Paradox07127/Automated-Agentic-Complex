import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionSpeed, type AvatarAction, type CharacterEntry } from '../../bridge';
import type { CharacterProfile, CharacterState } from '../../domain';
import { useDevMode } from '../../shell/devMode';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { ErrBar, Skel } from '../../ui';
import { PowerState, type GameTab } from '../../ui/game';
import { useCharEntrance, useDrawer, useSwitchFade } from './charMotion';
import { Commit } from './Commit';
import type { ConfirmSpec, Toast } from '../../shell/feedback';
import { CharKeys, HeadStrip } from './HeadStrip';
import { ImportPane } from './ImportPane';
import { doing } from '../../features/character/labels';
import { ExpressionList } from './ExpressionList';
import { GenerateTry } from './GenerateTry';
import { LookPane, useModTable, type LookTab } from './LookPane';
import { Manage } from './Manage';
import { MotionSwitches, MotionTable } from './MotionTable';
import { useCharacterProfile, useVoiceBinding } from './NameBlock';
import { NamePlate } from './NamePlate';
import { Panel } from './Panel';
import { PersonaPane } from './PersonaPane';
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
  /** `avatar.actions()`; null while loading or when it failed (`motionsError`). */
  actions: AvatarAction[] | null;
  motionsError: string | null;
  onRetryMotions: () => void;
  /** 「导入动作」 on the 导入 pane. */
  motionImport?: MotionImport;
  /** Imported and generated motions: the format tag, 改名 and 删除 in the 动作库. */
  library?: MotionLibrary;
  /** `character.importPackage` from 角色管理; `folder` picks a folder where the picker cannot take both. */
  onImportPackage?: (folder?: boolean) => void;
  /** `character.removePackage` from 角色管理, one or several after the page's one confirm. */
  onRemovePackage?: (cs: CharacterProfile[]) => void;
  /** The roster is read again after an uninstall found it changed: no uninstall until it is read. */
  rereading?: boolean;
  /** `character.exportPackage` from 角色管理. */
  onExportPackage?: (c: CharacterProfile) => void;
  /** 总览 or a detail pane; absent opens 动作. */
  pane?: Pane;
  /** A link's motion (`?row=`, an action id): selected and scrolled to when the page opens. */
  motionRow?: string;
  /** A link's motion tab (`?view=generate`): opened when the page opens and when a new link lands. */
  motionView?: 'generate';
  charState: CharacterState | null;
  /** Unsaved switches a demo opens with. */
  seed?: Record<string, boolean>;
  /** Motion a demo shows as playing on the desktop. */
  playing?: string | null;
  toast: Toast;
  /** The page's confirm: MMD, which unmounts this, asks before unsaved switches are dropped; absent, MMD goes at once. */
  ask?: (spec: ConfirmSpec) => void;
  /** A switch runs, the page's own or one from the tray or menu bar; absent, the page's own. */
  switching?: boolean;
  /** Gets the drawn scene's deck and compact layout, for the room under it. */
  onScene?: (s: SceneReport) => void;
}

export type Pane = 'overview' | 'manage' | 'motion' | 'look' | 'import' | 'voice' | 'persona';

/** The 动作 pane's own tabs: 动作库, 开关, 表情, 生成. */
type MotionTab = 'motion' | 'switches' | 'expression' | 'generate';

const PANES: readonly Pane[] = ['overview', 'manage', 'motion', 'look', 'import', 'voice', 'persona'];

export const isPane = (v: string | null): v is Pane => PANES.some((x) => x === v);

const NO_ACTIONS: AvatarAction[] = [];
const NO_LOOKS: Readonly<Record<string, unknown>> = {};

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
      setMotionTab('motion');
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
  const [herPick, setHerPick] = useState<{ character: string; id: string; seconds: number } | null>(null);
  const [herPlays, setHerPlays] = useState(0);
  const transport = useActionTransport(p.toast);
  const m = useMotions({
    character: p.current,
    actions,
    toast: p.toast,
    ...(p.seed ? { seed: p.seed } : {}),
    playing: p.playing ?? null,
    reported: transport.progress,
  });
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
  // 导入 sits under both 外观 (outfit mods) and 动作 (motions); the rail lights the one it was opened from, 动作 for a URL that opens it.
  const [importOf, setImportOf] = useState<'look' | 'motion'>('motion');
  const at: RailItem = pane === 'overview' || pane === 'manage' ? 'overview' : pane === 'persona' ? 'persona' : pane === 'look' ? 'look' : pane === 'voice' ? 'voice' : pane === 'import' ? importOf : 'motion';
  const modTable = useModTable(p.current, at === 'look');
  // An import opens 模组设置 only while the user is still where they started it.
  const place = useRef('');
  place.current = `${at}/${pane}`;
  const importedFrom = useRef<string | null>(null);
  /** True once she has it on. */
  const wear = (l: { id: string; name: string }) =>
    getBridge()
      .avatar.setAppearance(l.id)
      .then(
        () => {
          look.setId(l.id);
          p.toast(t('operator.wore', { name: l.name }));
          return true;
        },
        (e: unknown) => {
          failed(t('operator.wear'), p.toast)(e);
          return false;
        },
      );
  // A new appearance is put on at once; one with mod switches opens on them once she has it on.
  const outfit = useOutfitImport(p.toast, p.current, (a, owns) =>
    Promise.all([wear(a), modTable.reload().catch(() => NO_LOOKS)]).then(([worn, looks]) => {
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
  const switching = p.switching ?? p.sw.state.phase === 'running';
  const importing = importState.running || p.motionImport?.running === true || outfit.state === 'busy';
  const why = blockedReason(motion, p.offline, switching);
  const blocked = why ?? (importing ? t('heads.importing') : m.previewing ? t('operator.requesting') : null);
  // A renderer that sends `media` retimes the BGM; without it BGM plays at 1× only.
  const oneSpeed = motion != null && motion.media == null && (p.library?.byId[motion.id]?.hasBgm ?? false);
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
  // 设定 takes the narrow panel, every other detail pane the wide one.
  const panel = overview ? undefined : pane === 'persona' ? 'narrow' : 'wide';
  // 设定 and 声线 are the game's file pages: her name plate stands at the lower left.
  const plate = pane === 'persona' || pane === 'voice';
  const voice = useVoiceBinding(p.current, overview || plate);
  const profile = useCharacterProfile(p.current, overview);
  const mods = Object.hasOwn(modTable.looks, lookId) ? modTable.looks[lookId] : undefined;
  // A failed read keeps 模组设置, which then says so.
  const modTab = mods != null || modTable.failed;
  const lt = (lookTab === 'mod' && !modTab) || (lookTab === 'show' && layers.length === 0) ? 'look' : lookTab;
  const changes = rows.filter((r) => Object.hasOwn(m.changed, r.a.id)).map((r) => ({ label: r.a.label, on: m.changed[r.a.id] === true }));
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
  const saves = { offline: p.offline, lock: switching ? t('shared.switchLock') : null, changes: dev ? changes : [], saving: m.saving, onUndo: m.undo, onSave: m.save };
  const toMmd = (to: NavTarget) => {
    const leave = () => navigate(to);
    if (changes.length === 0 || !p.ask) return leave();
    p.ask({
      title: t('operator.leave.title'),
      note: t(to.page === 'features' ? 'operator.leave.toFeatures' : 'operator.leave.note', { count: changes.length }),
      danger: true,
      confirmLabel: t('operator.leave.confirm'),
      onConfirm: leave,
    });
  };
  const asked = previewAction?.character === p.current ? previewAction : undefined;

  const tabs: GameTab[] =
    at === 'look'
      ? [
          { id: 'look', label: t('operator.tab.outfits'), icon: 'look' },
          ...(layers.length > 0 ? [{ id: 'show', label: t('operator.tab.show'), icon: 'eye' as const }] : []),
          ...(modTab ? [{ id: 'mod', label: t('operator.tab.mods'), icon: 'tune' as const }] : []),
        ]
      : [
          { id: 'motion', label: t('operator.tab.library'), icon: 'play' },
          { id: 'switches', label: t('operator.tab.switches'), icon: 'tune' },
          { id: 'expression', label: t('common:nav.expressions'), icon: 'user' },
          { id: 'generate', label: t('common:nav.generate'), icon: 'bolt', dormant: plugins.motion_generation ? undefined : offReason('motion_generation') },
          // 动作编排 opens over the whole page (Page.tsx); it needs the avatar host.
          { id: 'chain', label: t('operator.tab.chain'), icon: 'hub', dormant: canAvatar ? undefined : t('operator.noAvatar.dev') },
        ];
  const tab = at === 'look' && pane === 'look' ? lt : pane === 'motion' ? motionTab : pane;
  // 导入 is a key beside its list now, not a tab; the rail keeps lighting the item it was opened from.
  const openImport = (of: 'look' | 'motion') => {
    setImportOf(of);
    go({ pane: 'import' });
  };
  const onTab = (id: string) => {
    if (at === 'look') {
      setLookTab(id as LookTab);
      if (pane !== 'look') go({ pane: 'look' });
    } else if (id === 'chain') {
      // 动作编排 takes the whole page: unsaved switches would go with this one.
      const open = () => go({ pane: 'chain' });
      if (changes.length === 0 || !p.ask) open();
      else p.ask({ title: t('operator.leave.title'), note: t('operator.leave.toChain', { count: changes.length }), danger: true, confirmLabel: t('operator.leave.confirm'), onConfirm: open });
    } else {
      setMotionTab(id as MotionTab);
      if (pane !== 'motion') go({ pane: 'motion' });
    }
  };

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
      {...(p.library ? { library: p.library } : {})}
      onImport={() => openImport('motion')}
    />
  );
  const switchRows = p.motionsError ? (
    <ErrBar message={t('operator.readFailed', { error: p.motionsError })} onRetry={p.onRetryMotions} />
  ) : p.actions == null ? (
    <Skel rows={8} />
  ) : (
    <MotionSwitches groups={groups} value={m.value} changed={m.changed} onToggle={dev ? m.toggle : m.apply} offline={p.offline} lock={switching} />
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
        <VoicePane character={p.current} toast={p.toast} />
      ) : pane === 'persona' ? (
        <PersonaPane character={p.current} toast={p.toast} />
      ) : (
        <Panel tabs={tabs} value={tab} onTab={onTab} pane={pane}>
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
          ) : pane === 'motion' ? null : pane === 'look' || (pane === 'import' && importOf === 'look') ? (
            <LookPane
              tab={pane === 'import' ? 'import' : lt}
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
              onRetryMods={() => void modTable.reload().catch(() => {})}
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
              onImport={() => openImport('look')}
              onMods={() => setLookTab('mod')}
            />
          ) : (
            unlinked(
              noAvatar ?? (p.offline ? t('operator.importPaused') : null),
              <ImportPane importing={importState} {...(p.motionImport ? { motionImport: p.motionImport } : {})} />,
            )
          )}
        </Panel>
      ),
      commit: deck && (onGenerate ? (
        <Commit
          {...saves}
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
          transport={play && transport.progress?.id === play.id ? <Transport progress={transport.progress} onControl={transport.control} /> : null}
        />
      )),
    },
    opRef,
  );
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

  return (
    <div ref={opRef} className={styles.op} data-view="operator" data-mode={s.mode} data-panel={s.panel} data-bare={isBare || undefined} data-deck={s.deck || undefined} data-drawer={drawer.open ? undefined : 'closed'} data-theme="light">
      <PageHeaderSlot
        tabs={<HeadStrip {...who} listRef={listRef} onImport={p.onImportPackage && (() => p.onImportPackage?.())} onExport={p.onExportPackage} onRemove={p.onRemovePackage} />}
      />
      {view.parts && s.mode === 'overview' && !manage && (
        <CharKeys {...who} onManage={() => go({ pane: 'manage' })} run={packageRun} bare={isBare} onBare={setBare} name={ch?.name} en={ch?.en} />
      )}
      {view.parts && s.mode === 'overview' && manage && (
        <Manage {...who} onBack={() => go({})} backoff={p.backoff} hidden={hidden} onRestart={wake.onClick} onImport={p.onImportPackage} onRemove={p.onRemovePackage} onExport={p.onExportPackage} run={packageRun} />
      )}
      <div ref={midRef} className={styles.mid} data-character-preview="">
        <Stage
          mode={s.mode}
          cube
          status={s.status}
          deck={s.deck}
          name={s.mode === 'overview' && view.parts && !manage ? (ch?.name ?? '') : ''}
          en={ch?.en}
          active={ch?.active}
          voice={voice}
          facts={{ look: lookRow?.name, version: ch?.version, bytes: ch?.bytes, profile }}
          onPersona={() => go({ pane: 'persona' })}
          activity={s.mode === 'overview' ? doing(p.charState?.activity ?? null) : null}
          offline={p.offline}
          backoff={p.backoff}
          hidden={hidden}
          onRestart={wake.onClick}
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
      {view.parts && plate && ch && <NamePlate name={ch.name} voice={voice?.voiceId ?? t('voice.defaultProfile')} />}
      {view.parts && s.right}
      <Rail
        value={at}
        sub={pane === 'import' || manage}
        unsaved={changes.length > 0}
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
