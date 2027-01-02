import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction, type CharacterEntry } from '../../bridge';
import { get, readVoiceBinding, seg } from '../../bridge/agentd';
import type { LibraryChange } from '../../bridge/character';
import type { CharacterProfileResponse } from '../../bridge/agentd-routes.generated';
import { unloadable, type PackActions } from './NameBlock';
import { bridgeFailure, type Failure } from '../../domain/errorText';
import type { CharacterProfile } from '../../domain';
import { FullWindow, PageHeaderSlot } from '../../shell/headerSlot';
import { navigate } from '../../shell/nav';
import { Icon, Skel } from '../../ui';
import { type GameTab } from '../../ui/game';
import { useCharEntrance, useDrawer, useSwitchFade } from './charMotion';
import { Commit } from './Commit';
import type { ConfirmSpec, Toast } from '../../shell/feedback';
import { settled } from '../../shell/toast';
import { CharKeys, HeadStrip, packBusy } from './HeadStrip';
import { motionImportReason } from '../../features/character/labels';
import { useHerNow } from '../../features/character/useHerNow';
import { ExpressionList } from './ExpressionList';
import { GenerateTry } from './GenerateTry';
import { LookPane, useModTable, type LookTab } from './LookPane';
import { Manage } from './Manage';
import { MocapTry } from './MocapTry';
import { useFigures } from '../../features/character/figures';
import { MotionTable } from './MotionTable';
import { Panel } from './Panel';
import { PersonaPane } from './PersonaPane';
import { StickerPane } from './StickerPane';
import { Rail, type RailItem } from './Rail';
import { UpdateCard, useUpdate } from './UpdateCard';
import { failed, firstPick, showHer, useSceneReport, type SceneReport } from './operatorScene';
import { herMotionReason, playHerMotion } from './api';
import { go, goTo } from './Side';
import { Stage, StageSkel, type StageMode } from './Stage';
import { VoicePane } from './VoicePane';
import { ONCE } from '../../features/character/PlayBar';
import { Transport, useActionTransport } from '../../features/character/Transport';
import { blockedReason, deckLine, groupMotions, useMotions } from './useMotions';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import { useWeapon } from './useWeapon';
import { useLook, useRosterFollowsLook } from '../../features/character/useLook';
import type { Again, Rebuild } from './PackageImport';
import { type NewOutfit, useOutfitImport } from './useOutfitImport';
import { useSectionSwitch } from './useSectionSwitch';
import { pendingHead, type SwitchState } from './useSwitch';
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
  /** `avatar.actions()`; null while loading and while none can come (`motionsUnread`). */
  actions: AvatarAction[] | null;
  motionsUnread: boolean;
  importState: ImportState;
  library: MotionLibrary;
  /** The import window; `folder` picks a folder where the picker cannot take both. */
  onImportPackage: (folder?: boolean, look?: boolean) => void;
  importPicking: 'files' | 'folder' | null;
  onRebuild: (c: Rebuild) => void;
  onRebuildAll: (list: Again[]) => void;
  onRemovePackage: (cs: CharacterProfile[]) => void;
  onExportPackage: (c: CharacterProfile) => void;
  undo?: PackActions['undo'];
  change?: LibraryChange | null;
  pane?: Pane;
  motionRow?: string;
  /** The persona field the address opens to edit. */
  personaOpen?: string | null;
  voiceTab?: 'cfg';
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
  imported?: number;
  /** The appearance just imported: 外观 opens on it, on its mod switches when it has some. */
  newOutfit?: NewOutfit | null;
  onNewOutfit?: (o: NewOutfit | null) => void;
  switching: boolean;
  onScene?: (s: SceneReport) => void;
}

const PANES = ['overview', 'manage', 'motion', 'generate', 'mocap', 'look', 'voice', 'persona'] as const;
export type Pane = (typeof PANES)[number];
export const isPane = (v: string | null): v is Pane => PANES.some((x) => x === v);

type MotionTab = 'motion' | 'expression';
type PersonaTab = 'persona' | 'stickers';

const NO_ACTIONS: AvatarAction[] = [];

export function Operator(p: OperatorProps) {
  const { t } = useTranslation(['character', 'common']);
  const actions = p.actions ?? NO_ACTIONS;
  const groups = useMemo(() => groupMotions(actions), [actions]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const [sel, setSel] = useState(p.motionRow ?? '');
  const [landed, setLanded] = useState(p.motionRow);
  const [motionTab, setMotionTab] = useState<MotionTab>('motion');
  const [personaTab, setPersonaTab] = useState<PersonaTab>('persona');
  const [landedPersona, setLandedPersona] = useState(p.personaOpen);
  if (p.personaOpen !== landedPersona) {
    setLandedPersona(p.personaOpen);
    if (p.personaOpen) setPersonaTab('persona');
  }
  // Only a click on a row plays a motion in the live preview; a new character starts on her idle.
  const [previewAction, setPreviewAction] = useState<{ character: string; id: string; request: number }>();
  const previewRequest = useRef(0);
  if (p.motionRow !== landed) {
    setLanded(p.motionRow);
    if (p.motionRow) {
      setSel(p.motionRow);
      setMotionTab('motion');
      setPreviewAction(undefined);
    }
  }
  const [modes, setModes] = useState(ONCE);
  const loop = modes.loop === 'one';
  // A motion that left the package, or another character, ends the preview for good.
  if (previewAction && (previewAction.character !== p.current || (p.actions && !p.actions.some((a) => a.id === previewAction.id && a.playable !== false && !a.missing)))) setPreviewAction(undefined);
  const [herPick, setHerPick] = useState<{ character: string; id: string; prompt: string } | null>(null);
  const [herPlays, setHerPlays] = useState(0);
  // A loop draws no progress line on the deck: only its player follows her reports.
  const looping = useRef(false);
  const transport = useActionTransport(p.toast, looping);
  const m = useMotions({
    character: p.current,
    actions,
    toast: p.toast,
    reported: transport.progress,
  });
  useEffect(() => {
    if (m.refused) p.toast(m.refused.text, { severity: 'danger' });
  }, [m.refused]);
  looping.current = m.play?.loop === true;
  const look = useLook();
  useRosterFollowsLook(look.id);
  const { importState } = p;
  const ch = p.roster.find((c) => c.id === p.current);
  const canRender = ch?.renderEnabled !== false;
  const pane = p.pane ?? 'motion';
  const figures = useFigures(pane === 'motion' ? p.current : '');
  const [lookTab, setLookTab] = useState<LookTab>('look');
  const [facial, setFacial] = useState<{ character: string; id: string | null }>({ character: p.current, id: null });
  const playingFacial = facial.character === p.current ? facial.id : null;
  // The shell holds the face across a hide; the page that showed the rows lit lets it go when it goes.
  const held = useRef(false);
  held.current = facial.id != null;
  useEffect(() => () => void (held.current && getBridge().avatar.preview.facial(null).catch(failed(t('expressions.stop'), p.toast))), []);
  const at: RailItem = pane === 'manage' ? 'overview' : pane;
  const modTable = useModTable(p.current, at === 'look');
  const importsSeen = useRef(p.imported);
  useEffect(() => {
    if (importsSeen.current === p.imported) return;
    importsSeen.current = p.imported;
    void modTable.reload();
  }, [p.imported]);
  const { newOutfit = null, onNewOutfit } = p;
  useEffect(() => {
    if (newOutfit) void modTable.reload().then((looks) => setLookTab(Object.hasOwn(looks, newOutfit.id) ? 'mod' : 'look'));
  }, [newOutfit]);
  const paneNow = useRef(pane);
  paneNow.current = pane;
  const qc = useQueryClient();
  const wear = (l: { id: string; name: string }, quiet = false) =>
    getBridge()
      .avatar.setAppearance(l.id)
      .then(
        () => {
          // In or out of a model of the user's she has another body, with motions of its own.
          if (appearances.some((a) => a.ownModel && (a.id === l.id || a.id === lookId))) void qc.invalidateQueries({ queryKey: ['character'] });
          look.setId(l.id);
          settled(['outfit']);
          if (!quiet) p.toast(t('operator.wore', { name: l.name }));
          return true;
        },
        (e: unknown) => {
          failed(t('operator.wear'), p.toast, ['outfit'])(e);
          return false;
        },
      );
  const outfit = useOutfitImport(p.toast, p.current, (o) => void wear(o, true).then((worn) => worn && paneNow.current === 'look' && onNewOutfit?.(o)));
  const [bare, setBare] = useState(false);
  const opRef = useRef<HTMLDivElement>(null);
  const drawer = useDrawer(opRef);
  const midRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useCharEntrance(opRef, midRef, listRef);
  useSwitchFade(midRef, p.current);

  const pick = rows.find((r) => r.a.id === sel) ?? firstPick(rows);
  const motion = pick?.a;
  const switching = p.switching;
  const importing = importState.running || outfit.state === 'busy';
  const why = blockedReason(motion, p.offline, switching);
  const blocked = why ?? (importing ? t('heads.importing') : m.previewing ? t('operator.requesting') : null);
  const appearances = ch?.appearances ?? [];
  const lookRow = appearances.find((l) => l.id === look.id) ?? appearances[0];
  const lookId = lookRow?.id ?? '';
  const { shown: weaponShown, setWeapon } = useWeapon(ch, p.toast);

  const manage = pane === 'manage';
  const overview = at === 'overview';
  const mode: StageMode = overview ? 'overview' : 'detail';
  const isBare = canRender && bare && pane === 'overview';
  const update = useUpdate(p.current, pane === 'overview' && p.current !== '');
  const card = update !== null && pane === 'overview' && !isBare;
  const { doing } = useHerNow(overview && canRender && !p.offline);
  const plate = pane === 'persona' || pane === 'voice';
  // The binding key is the 声线 pane's: its import and save read it again.
  const voice = useQuery({ queryKey: ['character', 'voice', p.current, 'binding'], queryFn: () => readVoiceBinding(p.current), enabled: (overview || plate) && p.current !== '' }).data ?? null;
  const plateVoice = t('name.plateVoice', { label: t('name.voice'), voice: voice?.voiceId ?? t('voice.defaultProfile') });
  const profile = useQuery({ queryKey: ['character', 'profile', p.current], queryFn: () => get<CharacterProfileResponse>(`/characters/${seg(p.current)}/profile`), enabled: overview && p.current !== '' }).data ?? null;
  const mods = Object.hasOwn(modTable.looks, lookId) ? modTable.looks[lookId] : undefined;
  const modTab = mods != null || modTable.failed != null;
  const lt = lookTab === 'mod' && !modTab ? 'look' : lookTab;
  // A pick goes when the character or the section changes: the bar never plays another character's motion.
  const onGenerate = pane === 'generate';
  const [paneWas, setPaneWas] = useState(pane);
  if (pane !== paneWas) setPaneWas(pane);
  // 动捕 picks its clip before 生成 opens.
  if (herPick && (herPick.character !== p.current || (pane !== paneWas && !onGenerate))) setHerPick(null);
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
  const deck = mode === 'detail' && (her != null || (pane === 'motion' && motionTab === 'motion'));
  const play = m.play;

  const tabs: GameTab[] =
    at === 'look'
      ? [
          { id: 'look', label: t('operator.tab.outfits'), icon: 'outfit' },
          ...(modTab ? [{ id: 'mod', label: t('operator.tab.mods'), icon: 'component' as const }] : []),
        ]
      : [
          { id: 'motion', label: t('operator.tab.library'), icon: 'motions' },
          { id: 'expression', label: t('common:nav.expressions'), icon: 'expression' },
        ];
  const tab = pane === 'look' ? lt : pane === 'motion' ? motionTab : pane;
  const onTab = (id: string) => {
    if (at === 'look') setLookTab(id as LookTab);
    else setMotionTab(id as MotionTab);
  };

  const chain = pane === 'motion';
  const chainRef = useRef<HTMLDivElement>(null);
  const [chainW, setChainW] = useState(0);
  const [removing, setRemoving] = useState(false);
  const removeMotions = (ids: string[]) => {
    const character = p.current;
    const run = async () => {
      setRemoving(true);
      for (const [i, id] of ids.entries()) {
        const r = await getBridge()
          .character.removeMotion(character, id, i > 0)
          .catch((e: unknown) => ({ ok: false as const, reason: bridgeFailure(e).code ?? '', detail: undefined }));
        if (!r.ok) {
          const title = p.library.byId[id]?.title ?? id;
          p.toast(t('motionTable.removeAsk.failed', { title, reason: motionImportReason(r.reason, r.detail) }), { severity: 'danger' });
          break;
        }
      }
      setRemoving(false);
      p.library.refresh();
    };
    p.ask({ title: t('motionTable.removeAsk.title', { count: ids.length }), note: t(ids.some((id) => p.library.byId[id]?.format === 'generated') ? 'herMotions.removeBothNote' : 'importPane.removeNote'), danger: true, confirmLabel: t('motionTable.removeAsk.confirm'), onConfirm: () => void run() });
  };
  const library = removing ? { ...p.library, busy: true } : p.library;

  const hidden = look.visible === false;
  const wake = hidden
    ? { label: t('name.show'), onClick: () => showHer(p.toast) }
    : { label: t('name.restart'), onClick: p.onRestart };
  const unread = p.actions == null && <Skel rows={8} still={p.motionsUnread} />;
  const table = unread || (
    <MotionTable
      groups={groups}
      figures={figures}
      sel={motion?.id ?? ''}
      reveal={p.motionRow}
      onSel={(id) => {
        setSel(id);
        setPreviewAction({ character: p.current, id, request: ++previewRequest.current });
      }}
      offline={p.offline}
      lock={switching}
      library={library}
      onImport={() => p.onImportPackage()}
      onRemove={removeMotions}
      value={m.value}
      onToggle={m.apply}
    />
  );
  const motionTabs: Record<Exclude<MotionTab, 'motion'>, { label: string; node: ReactNode }> = {
    expression: {
      label: t('common:nav.expressions'),
      node: <ExpressionList character={p.current} playing={playingFacial} onPlaying={(id) => setFacial({ character: p.current, id })} toast={p.toast} />,
    },
  };

  useSectionSwitch(at, opRef);
  const status = !deck ? null : onGenerate ? deckLine(herWhy, herBlocked, null) : deckLine(why, blocked, play);
  const right = overview ? null : pane === 'voice' ? (
    <VoicePane character={p.current} toast={p.toast} tab={p.voiceTab} />
  ) : pane === 'persona' ? (
    <Panel
      tabs={[
        { id: 'persona', label: t('persona.title'), icon: 'persona' },
        { id: 'stickers', label: t('stickers.title'), icon: 'g-image' },
      ]}
      value={personaTab}
      onTab={(id) => setPersonaTab(id as PersonaTab)}
      pane="persona"
    >
      {personaTab === 'stickers' ? (
        <StickerPane character={p.current} name={ch?.name ?? ''} stickers={ch?.stickers} toast={p.toast} />
      ) : (
        <PersonaPane character={p.current} toast={p.toast} open={p.personaOpen} embedded />
      )}
    </Panel>
  ) : pane === 'generate' ? (
    <Panel label={t('operator.generate')} pane={pane}>
      <section className={styles.motions}>
        <GenerateTry character={p.current} toast={p.toast} stamp={herPlays} selected={her?.id ?? null} onSelect={(x) => paneNow.current === 'generate' && setHerPick(x && { character: p.current, ...x })} onTable={(id) => (setSel(id), setMotionTab('motion'), go({ pane: 'motion', row: id }))} />
      </section>
    </Panel>
  ) : pane === 'mocap' ? (
    <Panel label={t('common:nav.mocap')} pane={pane}>
      <section className={styles.motions}>
        <MocapTry character={p.current} onShow={(m) => (setHerPick({ character: p.current, ...m }), go({ pane: 'generate' }))} />
      </section>
    </Panel>
  ) : (
    <Panel {...(tabs.length > 1 ? { tabs, value: tab, onTab } : { label: t('common:nav.appearance') })} pane={pane}>
      {pane === 'motion' && (
        // Stays mounted, hidden, under the pane's other tabs: a return to 动作表 does not build every row again.
        <section className={styles.motions} aria-label={t('operator.tab.library')} hidden={motionTab !== 'motion'}>
          {table}
        </section>
      )}
      {pane === 'motion' ? motionTab !== 'motion' && (
        <section className={styles.motions} aria-label={motionTabs[motionTab].label}>
          {motionTabs[motionTab].node}
        </section>
      ) : pane === 'look' ? (
        <LookPane
          tab={lt}
          character={p.current}
          appearances={appearances}
          missing={ch?.missingOutfits ?? []}
          lookId={lookId}
          onWear={(l) => void wear(l)}
          weaponShown={weaponShown}
          onWeapon={(shown) => setWeapon(p.current, shown)}
          mods={mods}
          garments={modTable.garments.includes(lookId)}
          modsUnreadable={modTable.unreadable}
          modsFailed={modTable.failed}
          ro={p.offline ? t('commit.offline') : switching ? t('operator.switching') : null}
          outfit={outfit}
          onImport={(folder) => p.onImportPackage(folder, true)}
          onRebuild={(l) => p.onRebuild({ id: l.id, name: l.name, head: l.thumb, look: true })}
          landed={newOutfit}
          onDismiss={() => onNewOutfit?.(null)}
          importing={importState}
          toast={p.toast}
          onMods={() => setLookTab('mod')}
        />
      ) : null}
    </Panel>
  );
  const commit = deck && (onGenerate ? (
    <Commit
      offline={p.offline}
      now={her?.prompt ?? null}
      blocked={herBlocked}
      onPlay={() => her && playHer(her.id)}
      looping={m.play?.loop === true}
      onStop={() => void m.stop()}
    />
  ) : (
    <Commit
      offline={p.offline}
      now={motion?.label ?? null}
      blocked={blocked}
      hidden={hidden}
      onPlay={() => motion && void m.preview(motion, modes.speed, loop)}
      looping={m.play?.loop === true}
      onStop={() => void m.stop()}
      player={{
        modes,
        onModes: setModes,
        progress: play && !play.loop ? play.progress : null,
        clock: play && !play.loop ? play.clock : null,
        transport: play && transport.progress?.id === play.id ? <Transport progress={transport.progress} onControl={transport.control} seeking={transport.seeking} /> : null,
      }}
    />
  ));
  useLayoutEffect(() => {
    const el = chainRef.current;
    if (!el) return;
    const fit = () => setChainW(el.offsetWidth);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [chain]);
  useSceneReport(opRef, deck, p.onScene);
  const packageRun = importState.running && importState.kind === 'package' ? importState : null;
  const who = {
    roster: p.roster,
    current: p.current,
    pending: pendingHead(p.sw.state, switching),
    offline: p.offline,
    importing,
    onPick: p.sw.request,
  };
  const cantLoad = p.offline && !hidden ? unloadable(p.avatarFailure ?? null, ch) : null;

  return (
    <div
      ref={opRef}
      className={styles.op}
      data-view="operator"
      data-mode={mode}
      data-panel={overview ? undefined : 'wide'}
      data-bare={isBare || undefined}
      data-deck={deck || undefined}
      data-update={card || undefined}
      data-chain={chain || undefined}
      data-drawer={drawer.open ? undefined : 'closed'}
      data-theme="light"
      style={{ '--chain-w': `${chainW}px` } as CSSProperties}
    >
      <PageHeaderSlot
        tabs={<HeadStrip {...who} listRef={listRef} onImport={() => p.onImportPackage()} onExport={p.onExportPackage} onRemove={p.onRemovePackage} />}
      />
      {isBare && <FullWindow deco="page" />}
      {overview && !manage && (
        <CharKeys {...who} onManage={() => go({ pane: 'manage' })} run={packageRun} bare={isBare} onBare={canRender ? setBare : undefined} name={ch?.name} en={ch?.en} />
      )}
      {manage && (
        <Manage {...who} onBack={() => go({})} backoff={p.backoff} hidden={hidden} failure={p.avatarFailure ?? null} onRestart={wake.onClick} onImport={p.onImportPackage} picking={p.importPicking} onRebuild={p.onRebuild} onRebuildAll={p.onRebuildAll} onRemove={p.onRemovePackage} onExport={p.onExportPackage} run={packageRun} unloadable={cantLoad} />
      )}
      <div ref={midRef} className={styles.mid} data-character-preview="">
        <Stage
          mode={mode}
          status={status}
          deck={deck}
          name={overview && !manage && !card ? (ch?.name ?? '') : ''}
          en={ch?.en}
          active={canRender && ch?.active}
          voice={voice}
          facts={{ look: lookRow?.name, version: ch?.version, bytes: ch?.bytes, profile }}
          pack={{
            onExport: ch && !ch.origin ? () => p.onExportPackage(ch) : undefined,
            onRemove: ch ? () => p.onRemovePackage([ch]) : undefined,
            onHide: canRender && ch?.active && !hidden && !p.offline ? () => void getBridge().avatar.setVisible(false).catch(failed(t('name.hide'), p.toast)) : undefined,
            undo: p.undo,
            onManage: () => go({ pane: 'manage' }),
            busy: packBusy(who, t),
          }}
          activity={canRender && overview ? doing : null}
          offline={p.offline}
          backoff={p.backoff}
          hidden={hidden}
          failure={p.avatarFailure}
          onRestart={wake.onClick}
          unloadable={cantLoad && { failure: cantLoad, busy: packBusy(who, t), onReimport: () => p.onImportPackage() }}
          manage={manage}
          sw={p.sw.state}
          switching={switching}
          currentName={ch?.name ?? ''}
          onRetry={p.sw.retry}
          onDismiss={p.sw.dismiss}
          characterId={canRender ? p.current : null}
          previewAction={previewAction?.id}
          previewRequest={previewAction?.request}
          previewAppearance={lookId}
          loop={loop}
          bare={isBare}
        />
      </div>
      {plate && ch && (
        <div className={plateStyles.plate} data-nameplate-low="">
          <div className={plateStyles.file} data-stub="FilePlate">
            <h2 className={plateStyles.name} title={ch.name}>
              {ch.name}
            </h2>
            <span className={plateStyles.voice} title={plateVoice}>
              <Icon name="sound" size={15} />
              {plateVoice}
            </span>
          </div>
        </div>
      )}
      {right}
      {card && ch && (
        <UpdateCard key={`${p.current} ${update.version}`} character={p.current} name={ch.name} update={update} lostLook={ch.lostLook} change={p.change ?? null} onUndo={() => p.undo?.run()}
          blocked={p.offline ? t('shared.notRunning') : switching ? t('shared.switchLock') : null} toast={p.toast} />
      )}
      {chain && (
        <div ref={chainRef} className={styles.chain}>
          <button type="button" className={styles.graph} data-stub="ChainKey" onClick={() => go({ pane: 'chain' })}>
            <Icon name="hub" size={20} />
            <span className={styles.graphName}>{t('operator.tab.chain')}</span>
            <i className={styles.ex} aria-hidden="true" />
          </button>
        </div>
      )}
      <Rail
        canRender={canRender}
        value={at}
        sub={manage}
        onGo={(item) => {
          drawer.show();
          goTo(item);
        }}
        onMmd={navigate}
        onCurrent={drawer.toggle}
      />
      {commit}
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
