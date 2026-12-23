import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { PackageCleanup } from '../../bridge/character';
import type { CharacterProfile } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { bridgeFailure, CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, failureLine, parseFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { FullWindow, PageHeaderSlot } from '../../shell/headerSlot';
import { Btn, CharacterArt, Empty, ErrBar, Spinner, Switch } from '../../ui';
import { GameSeg, Ground, PowerState, TrainingRoom } from '../../ui/game';
import { failure, readRunningTasks, readState } from './api';
import { demo as slot } from './demoSlot';
import { shellFailure, sizeText } from './labels';
import { appNow } from '../../bridge/clock';
import { useFeedback, usePageParams, type Toast } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { MmdPage } from '../mmd/Page';
import { MotionGraph } from './graph/MotionGraph';
import { usePackageImport } from './PackageImport';
import { bytesOf } from './Manage';
import { isPane, Operator, OperatorSkel } from './Operator';
import type { SceneReport } from './operatorScene';
import { SWITCH_STAGES } from './switchStages';
import { currentOf, RUNTIME_DOWN, useHostCharacter, useMmdSync } from '../../features/character/useHostCharacter';
import { PER_CHARACTER } from '../../data/characterSwitch';
import { ROSTER_KEY, useRoster } from '../../data/roster';
import { useMotionImport } from './useMotionImport';
import { useMotionLibrary } from '../../features/character/useMotionLibrary';
import { useImportState } from '../../features/character/useImportState';
import { useSwitch, type SwitchState } from './useSwitch';
import styles from './Page.module.css';
import { useAgentdConnection } from '../../data/agentdConnection';
import { CATALOG_CHANGED } from '../../../../protocol/ui-bridge/shell.mts';

type Roster = CharacterEntry[];

const NO_ROSTER: Roster = [];
/** How long agentd may take to answer after a restart before the page says it did not come back. */
const AGENTD_RESTART_WAIT_MS = 30_000;
/** A rejected bridge call in one line. */
const opFailure = (e: unknown) => failureLine({ code: bridgeFailure(e).code ?? '', detail: bridgeFailure(e).detail ?? undefined });

function reportUninstallCleanup(cleanup: PackageCleanup, label: string, toast: Toast, removed = false) {
  const line = (status: string) => i18next.t(removed ? 'character:page.cleanup.removed' : 'character:page.cleanup.of', { label, status });
  if (cleanup.stage === 'complete') return toast(line(i18next.t('character:page.cleanup.complete')));
  if (cleanup.stage === 'superseded') return toast(line(i18next.t('character:page.cleanup.superseded')), { severity: 'warning' });
  const status = i18next.t(cleanup.stage === 'state' ? 'character:page.cleanup.state'
    : cleanup.stage === 'facts' ? 'character:page.cleanup.facts' : 'character:page.cleanup.unknown');
  const { id, intent } = cleanup;
  const unconfirmed = () => toast(i18next.t('character:page.cleanup.unconfirmed', { label }), { severity: 'danger' });
  toast(line(status), {
    severity: 'danger', persistent: true,
    action: { label: i18next.t('character:page.cleanup.retry'), onClick: () => void getBridge().character.removePackage({ id, intent }).then(
      (r) => r.cleanup ? reportUninstallCleanup(r.cleanup, label, toast) : unconfirmed(),
      unconfirmed,
    ) },
  });
}

/** The uninstall confirm's 同时删除…的记忆和状态: off unless switched on. */
function ForgetRow({ name, onChange }: { name: string; onChange: (on: boolean) => void }) {
  const { t } = useTranslation('character');
  const [on, setOn] = useState(false);
  const label = t('page.forget', { name });
  return (
    <div className={styles.forget}>
      <span aria-hidden="true">{label}</span>
      <Switch checked={on} label={label} onChange={(v) => (setOn(v), onChange(v))} />
    </div>
  );
}
/** The batch uninstall confirm: the chosen characters as chips, then one 删除 | 保留 for all their memories (保留 unless switched);
 *  a damaged package keeps its memories either way, so only the healthy ones count and none leaves no switch. */
function BatchRows({ chosen, onChange }: { chosen: CharacterProfile[]; onChange: (forget: boolean) => void }) {
  const { t } = useTranslation(['character', 'common']);
  const [forget, setForget] = useState(false);
  const healthy = chosen.filter((c) => !c.damaged).length;
  const label = t('page.forgetAll', { count: healthy });
  return (
    <>
      <ul className={styles.chips} aria-label={t('page.chosen')}>
        {chosen.map((c) => (
          <li key={c.id}>
            <CharacterArt src={c.head} name={c.name} kind="head" w={22} h={22} />
            <b>{c.name}</b>
            <span>{c.damaged ? t('page.damaged') : c.bytes !== undefined ? sizeText(c.bytes) : ''}</span>
          </li>
        ))}
      </ul>
      {healthy > 0 && (
        <div className={styles.forget} data-batch="">
          <span aria-hidden="true">{label}</span>
          <GameSeg
            size="sm"
            label={label}
            value={forget ? 'forget' : 'keep'}
            options={[{ value: 'forget', label: t('common:actions.delete') }, { value: 'keep', label: t('page.keep') }]}
            onChange={(v) => (setForget(v === 'forget'), onChange(v === 'forget'))}
          />
        </div>
      )}
    </>
  );
}

/** How one uninstall went: `reason` is a failure's words, `thrown` a rejected call, `sync` an unconfirmed catalog sync,
 *  `changed` a catalog that is not what the page read, `unclean` memories left behind, `reported` a cleanup with its own toasts. */
type Outcome = { removed: boolean; reason?: string; danger?: boolean; thrown?: boolean; sync?: boolean; changed?: boolean; unclean?: boolean; reported?: boolean };

/** The `ok` demo opened on 动作 has two unsaved switches, as the prototype does; its 总览 has none. */
const OK_SEED = { stretch: false, watch: true };

function initialSwitch(demo: string | null, roster: Roster | undefined): SwitchState {
  const target = roster?.find((c) => c.id === (demo === 'switchfail' ? slot.switchReject?.id : 'voice_a'));
  if (!target) return { phase: 'idle' };
  if (demo === 'switching') return { phase: 'running', target };
  if (demo === 'switchfail') return { phase: 'failed', target, stage: SWITCH_STAGES.indexOf(slot.switchReject!.stage), reason: slot.switchReject!.reason };
  return { phase: 'idle' };
}

/** 角色：训练场上的实机舞台。默认（`?pane=overview`）是总览，`?pane=manage` 是角色管理；`?pane=motion|look|import|voice` 是外观、动作、声线的详情，`?pane=chain` 是占满页面的动作编排；她的状态曲线在诊断 › 行为决策。 */
export function CharacterPage() {
  const { t } = useTranslation(['character', 'common', 'features', 'motions']);
  const { state, demo } = useDemo();
  const fb = useFeedback();
  const params = usePageParams();
  const row = params.get('row');
  const view = params.get('view');
  const pane = params.get('pane');
  // MMD is a pane of 角色 with its own stage and panel; the heads row's switch is the page's.
  const mmd = pane === 'mmd';
  const bridge = getBridge();
  const canAvatar = bridge.capabilities.avatar;
  const host = useHostCharacter(canAvatar);
  // A finished MMD sync changes her actions.
  useMmdSync(canAvatar);

  const list = useRoster(canAvatar);
  // Page clock of the last state read: where the curves stop when agentd goes away.
  const [readAt, setReadAt] = useState<number>();
  const cs = useQuery({
    queryKey: ['character', 'state'],
    queryFn: async () => {
      const s = await readState();
      setReadAt(appNow());
      return s;
    },
  });
  const conn = useAgentdConnection();
  const toast = fb.toast;
  useEffect(() => {
    if (!canAvatar || conn.data !== 'connected') return;
    let closed = false;
    void getBridge().character.removePackage({ recover: true }).then((r) => {
      if (!closed) for (const cleanup of r.cleanups ?? []) reportUninstallCleanup(cleanup, cleanup.id, toast);
    }, (e: unknown) => {
      if (!closed) toast(t('page.cleanup.readFailed', { reason: opFailure(e) }), { severity: 'danger' });
    });
    return () => { closed = true; };
  }, [canAvatar, conn.data, toast]);
  // agentd can be running again before the shell is connected to it, so a state read then still failed as offline.
  useEffect(() => {
    if (conn.data === 'connected' && cs.error != null && failure(cs.error).kind === 'offline') void cs.refetch();
  }, [conn.data]);
  // No catalog when the shell has no avatar or does not implement the op.
  const noCatalog = !canAvatar || bridgeFailure(list.error).code === 'not_implemented';
  const roster = noCatalog ? NO_ROSTER : list.data;
  const inactive = host.known && host.current === null && host.avatar?.state === 'stopped' && !roster?.some((c) => c.active);
  const her = inactive ? undefined : currentOf(roster?.filter((c) => !c.damaged), host.current);
  const cur = her?.id ?? '';
  const name = roster?.find((c) => c.id === cur)?.name ?? '';
  const motions = useQuery({ queryKey: ['character', 'motions', cur], queryFn: () => getBridge().avatar.actions(), enabled: canAvatar && roster != null && host.shown != null });
  const qc = useQueryClient();
  // An imported motion added, renamed or removed rebuilt her pack: 动作编排 reads its graph and pools again.
  const packRebuilt = () => {
    void motions.refetch();
    void qc.invalidateQueries({ queryKey: ['character', 'motion-graph'] });
    void qc.invalidateQueries({ queryKey: ['character', 'motion-groups'] });
  };
  const library = useMotionLibrary({ character: cur, onChanged: packRebuilt });
  // A motion dropped on the desktop imports without this page: its end rebuilt her pack too.
  const importing = useImportState();
  const motionRun = importing.running && importing.kind === 'motion';
  const wasMotionRun = useRef(motionRun);
  useEffect(() => {
    if (wasMotionRun.current && !motionRun) {
      packRebuilt();
      library.refetch();
    }
    wasMotionRun.current = motionRun;
  });
  // importMotion resolves once the restarted avatar is back, so its list has the new action.
  const motionImport = useMotionImport(() => {
    packRebuilt();
    library.refetch();
  });
  const sw = useSwitch({
    initial: { phase: 'idle' },
    runningTasks: readRunningTasks,
    ask: fb.ask,
    onDone: (c) => {
      host.confirm(c.id);
      for (const queryKey of PER_CHARACTER) void qc.invalidateQueries({ queryKey });
      fb.toast(t('page.switched', { name: c.name }));
    },
  });
  const seeded = useSwitchDemo(sw, demo, roster);

  const avatarState = demo === 'offline' ? 'stopped' : host.avatar?.state;
  const offline = avatarState != null && RUNTIME_DOWN.has(avatarState);
  const backoff = demo === 'offline' ? null : (host.avatar?.backoff ?? null);
  // A switch from the tray or menu bar runs on the host only.
  const switching = host.switching || sw.state.phase === 'running';
  const [scene, setScene] = useState<SceneReport>({ deck: false, compact: false });
  // The same report again keeps the state, so the page and the operator under it do not draw again.
  const onScene = useCallback((s: SceneReport) => setScene((o) => (o.deck === s.deck && o.compact === s.compact ? o : s)), []);
  const disconnected = conn.data === 'offline' || (cs.error != null && failure(cs.error).kind === 'offline');
  const stateError = state === 'error' || (cs.isError && !disconnected);
  // A library without characters; its only way on is an import, and there is no character state to report on.
  const empty = !noCatalog && list.data?.length === 0;
  const listError = !noCatalog && list.isError;
  const loading = state === 'loading' || (!noCatalog && list.isPending) || !seeded;
  const none = state === 'empty' || cs.data === null;
  const restart = () =>
    void getBridge()
      .supervisor.restart('avatar')
      .then(
        () => fb.toast(t('page.restarting')),
        (e: unknown) => fb.toast(t('page.restartFailed', { reason: shellFailure(e) }), { severity: 'danger' }),
      );
  // The shell's restart call returns at once; agentd's restart is done when the page finds it connected again.
  const [agentdRestart, setAgentdRestart] = useState(false);
  const restartAgentd = () => {
    if (agentdRestart) return;
    setAgentdRestart(true);
    void getBridge()
      .supervisor.restart('agentd')
      .then(
        () => fb.toast(t('page.reconnecting')),
        (e: unknown) => {
          setAgentdRestart(false);
          fb.toast(t('scene.failed', { what: t('common:actions.restartBackgroundService'), reason: opFailure(e) }), { severity: 'danger' });
        },
      );
  };
  useEffect(() => {
    if (!agentdRestart) return;
    if (!disconnected) {
      setAgentdRestart(false);
      toast(t('page.agentdBack'));
      return;
    }
    const id = setTimeout(() => {
      setAgentdRestart(false);
      toast(t('page.agentdNotBack'), { severity: 'danger' });
    }, AGENTD_RESTART_WAIT_MS);
    return () => clearTimeout(id);
  }, [agentdRestart, disconnected, toast, t]);
  // A package installed over hers keeps her id: what the page read of her is read again, and the operator starts anew.
  const [replaced, setReplaced] = useState(0);
  const [imported, setImported] = useState(0);
  const leaveOperator = useRef<(go: () => void) => void>(null);
  // The dance page takes the place of the operator or 动作编排, whose unsaved edits would go with them.
  const leave = (go: () => void) => {
    if (leaveOperator.current) return leaveOperator.current(go);
    if (!document.querySelector('[data-motion-graph] [data-unsaved]')) return go();
    fb.ask({ title: t('motions:graph.leave.title'), danger: true, confirmLabel: t('operator.leave.confirm'), onConfirm: go });
  };
  const packages = usePackageImport(fb.toast, (ids) => {
    void qc.invalidateQueries({ queryKey: ['character'] });
    if (ids.includes(cur)) setReplaced((n) => n + 1);
    else if (ids.length === 0) setImported((n) => n + 1);
  }, { current: her, onSwitch: (c) => (switching ? fb.toast(t('heads.switching'), { severity: 'warning' }) : sw.request(c, cur, name)), leave });
  // Files dropped on her open this page with `?import=`: they are read as if picked here.
  const handed = params.get('import');
  useEffect(() => {
    if (handed && canAvatar) packages.take(handed);
  }, [handed]);
  // Files dragged over the page; the overlay stands while they are.
  const [over, setOver] = useState(false);
  const files = (e: DragEvent) => canAvatar && !noCatalog && e.dataTransfer.types.includes('Files');
  const onDrop = (e: DragEvent) => {
    if (!files(e)) return;
    e.preventDefault();
    setOver(false);
    if (sw.state.phase === 'running' || host.switching) return fb.toast(t('heads.switching'), { severity: 'warning' });
    if (importing.running) return fb.toast(t('heads.importing'), { severity: 'warning' });
    packages.drop([...e.dataTransfer.files]);
  };
  // Read again, not removed again: the user confirms on what the roster now says. No uninstall until it is read; a failed
  // read shows the list's own failure bar. Resolves to whether the read succeeded.
  const [rereading, setRereading] = useState(false);
  const reread = async () => {
    setRereading(true);
    const since = Date.now();
    // A read already under way may have started before the refusal: it is dropped and the roster read afresh. Another
    // change to the roster may replace that read on the way; the one that replaced it is waited for.
    await qc.cancelQueries({ queryKey: ROSTER_KEY, exact: true });
    let read = await list.refetch();
    while (read.isFetching) read = await list.refetch({ cancelRefetch: false });
    setRereading(false);
    return read.isSuccess && read.dataUpdatedAt >= since;
  };
  /** Removes one character and says how it went; the follow-up cleanup toasts are hers. */
  const removeOne = (c: CharacterProfile, forget: boolean): Promise<Outcome> =>
    (c.damaged ? getBridge().character.removePackage({ id: c.id, damaged: true }) : getBridge().character.removePackage(c.id, forget)).then(
      (r): Outcome => {
        if (!r.ok) {
          if (r.reason === 'cancelled') return { removed: false };
          if (r.reason === CATALOG_SYNC_UNCONFIRMED) return { removed: false, reason: catalogSyncWarning(), sync: true };
          if (r.reason === CATALOG_CHANGED) return { removed: false, changed: true };
          return { removed: false, reason: failureLine(parseFailure(r.reason)), danger: true };
        }
        if (r.cleanup) {
          reportUninstallCleanup(r.cleanup, c.name, fb.toast, true);
          return { removed: true, reported: true };
        }
        if (r.forgetFailed) return { removed: true, unclean: true, danger: true };
        return { removed: true };
      },
      (e: unknown) => ({ removed: false, reason: opFailure(e), danger: true, thrown: true }),
    );
  const removePackage = (c: CharacterProfile) => {
    const remove = (forget = false) =>
      void removeOne(c, forget).then((o) => {
        if (o.changed) return void reread().then((ok) => ok && fb.toast(t('page.catalogChanged'), { severity: 'warning', persistent: true }));
        if (o.sync) {
          void qc.invalidateQueries({ queryKey: ['character'] });
          return fb.toast(o.reason!, { severity: 'warning', persistent: true });
        }
        if (o.reason !== undefined) return fb.toast(t('page.removeFailed', { reason: o.reason }), o.thrown ? { severity: 'danger' } : { severity: 'danger', persistent: true });
        if (!o.removed) return;
        if (o.unclean) fb.toast(t('page.removedUnclean', { name: c.name }), { severity: 'danger', persistent: true });
        else if (!o.reported) fb.toast(t('page.removed', { name: c.name }));
        void qc.invalidateQueries({ queryKey: ['character'] });
      });
    if (c.damaged) return remove(); // the shell asks for this exact damaged package
    const last = roster?.length === 1;
    let forget = false;
    fb.ask({
      title: t('page.remove.title', { name: c.name }),
      alarm: t('page.remove.alarm', { count: 1 }),
      note: (last ? t('page.remove.last') : c.id === cur ? t('page.remove.current') : '').trim() || undefined,
      children: <ForgetRow name={c.name} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: t('page.remove.confirm'),
      onConfirm: () => remove(forget),
    });
  };
  const removePackages = (cs: CharacterProfile[]) => {
    if (cs.length === 0) return;
    if (cs.length === 1) return removePackage(cs[0]!);
    const freed = bytesOf(cs);
    const all = roster?.length === cs.length;
    const withCur = cs.some((c) => c.id === cur);
    let forget = false;
    // One after another, hers last: the shell switches away from her once, to one who stays.
    const run = async () => {
      const order = [...cs.filter((c) => c.id !== cur), ...cs.filter((c) => c.id === cur)];
      const outcomes: Outcome[] = [];
      for (const c of order) outcomes.push(await removeOne(c, forget));
      void qc.invalidateQueries({ queryKey: ['character'] });
      const read = outcomes.some((o) => o.changed) && (await reread());
      const changed = t(read ? 'page.catalogChanged' : 'page.catalogChangedUnread');
      const lines = outcomes.flatMap((o, i) => {
        const name = order[i]!.name;
        const line = o.changed ? t('page.batch.line', { name, reason: changed }) : o.unclean ? t('page.batch.unclean', { name }) : o.reason !== undefined ? t('page.batch.line', { name, reason: o.reason }) : undefined;
        return line ? [t('page.batch.sep', { line })] : [];
      });
      const sum = t('page.batch.sum', { done: outcomes.filter((o) => o.removed).length, count: order.length, lines: lines.join('') });
      if (outcomes.some((o) => o.danger)) fb.toast(sum, { severity: 'danger', persistent: true });
      else if (lines.length > 0) fb.toast(sum, { severity: 'warning', persistent: true });
      else fb.toast(sum);
    };
    fb.ask({
      title: t('page.batch.title', { count: cs.length }),
      alarm: t('page.remove.alarm', { count: cs.length }),
      note: t('page.batch.note', {
        freed: freed !== null ? t('page.batch.freed', { size: sizeText(freed) }) : '',
        more: all ? t('page.batch.all') : withCur ? t('page.remove.current') : '',
      }),
      children: <BatchRows chosen={cs} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: t('page.batch.confirm', { count: cs.length }),
      onConfirm: () => void run(),
    });
  };
  const exportPackage = (c: CharacterProfile) =>
    void getBridge()
      .character.exportPackage(c.id)
      .then(
        (r) => {
          if (!r.ok) return r.reason === 'cancelled' ? undefined : fb.toast(t('page.exportFailed', { reason: failureLine({ code: r.reason, detail: r.detail }) }), { severity: 'danger', persistent: true });
          fb.toast(t('page.exported', { file: r.file, stripped: r.stripped > 0 ? t('page.stripped', { count: r.stripped }) : '' }));
        },
        (e: unknown) => fb.toast(t('page.exportFailed', { reason: opFailure(e) }), { severity: 'danger' }),
      );
  // Her actions are read once she runs; a stopped renderer would leave the list loading.
  const motionsError = motions.isError ? t(bridgeFailure(motions.error).code === 'not_implemented' ? 'packages.notSupported' : 'features:character.rendererNoResponse')
    : offline && motions.data == null ? t('commit.offline') : null;

  let body;
  if (loading) body = <OperatorSkel />;
  // A failed reread keeps the roster it had, and the drafts with it.
  else if (!roster) body = <ErrBar message={t('page.listFailed')} onRetry={() => void list.refetch()} />;
  else if (empty)
    body = (
      <section className={styles.empty} aria-label={t('page.empty')} data-character-empty="">
        <Empty
          icon="user"
          title={t('page.empty')}
          action={
            <>
              <Btn size="sm" variant="secondary" loading={packages.picking === 'files'} onClick={() => packages.start()} data-guide="char-import">
                {t('page.importOperator')}
              </Btn>
              {!bridge.capabilities.filesOrFolderPicker && (
                <Btn size="sm" variant="secondary" loading={packages.picking === 'folder'} onClick={() => packages.start(true)}>
                  {t('page.importFolder')}
                </Btn>
              )}
            </>
          }
        />
      </section>
    );
  else if (pane === 'chain')
    body = (
      <>
        <FullWindow />
        <MotionGraph character={cur} name={name} switching={switching} offline={offline} toast={fb.toast} ask={fb.ask} />
      </>
    );
  else if (mmd)
    body = (
      <div className={styles.sw}>
        {listError && <ErrBar message={t('page.listStale')} onRetry={() => void list.refetch()} />}
        <MmdPage
          key={replaced}
          shell={{
            // A switch from the tray has no target here: '' locks every head.
            pending: sw.state.phase === 'running' ? sw.state.target.id : switching ? '' : null,
            onPick: (c) => sw.request(c, cur, name),
            onImport: () => packages.start(),
            sw: sw.state,
            onRetry: sw.retry,
            onDismiss: sw.dismiss,
            onScene,
          }}
        />
      </div>
    );
  else
    body = (
      <div className={styles.sw}>
        {listError && <ErrBar message={t('page.listStale')} onRetry={() => void list.refetch()} />}
        <Operator
          key={replaced}
          roster={roster}
          current={cur}
          sw={{ state: sw.state, request: (c) => sw.request(c, cur, name), retry: sw.retry, dismiss: sw.dismiss }}
          switching={switching}
          onScene={onScene}
          offline={offline}
          backoff={backoff}
          onRestart={restart}
          avatarFailure={demo === 'offline' || !host.avatar?.code ? null : { code: host.avatar.code, ...(host.avatar.detail ? { detail: host.avatar.detail } : {}) }}
          actions={canAvatar ? (motions.data ?? null) : []}
          motionsError={motionsError}
          onRetryMotions={() => void motions.refetch()}
          motionImport={motionImport}
          library={library}
          // ImportPane's 导入文件夹 passes `folder` through Operator.
          onImportPackage={packages.start}
          importPicking={packages.picking}
          onRebuild={packages.rebuild}
          onRemovePackage={removePackages}
          rereading={rereading}
          onExportPackage={exportPackage}
          pane={isPane(pane) ? pane : 'overview'}
          {...(row && pane === 'motion' ? { motionRow: row } : {})}
          {...(pane === 'persona' ? { personaOpen: { edit: params.get('edit'), more: params.get('more') } } : {})}
          {...(pane === 'motion' && (view === 'generate' || view === 'switches') ? { motionView: view } : {})}
          // A link to a row of 语音 lands on 声线, which holds them all.
          {...(pane === 'voice' && (params.get('tab') === 'cfg' || row) ? { voiceTab: 'cfg' as const } : {})}
          // agentd's state of the character before a switch is not hers.
          charState={none || cs.data?.character_id !== cur ? null : cs.data}
          {...(demo === 'ok' && pane === 'motion' ? { seed: OK_SEED } : {})}
          playing={demo === 'playing' ? 'nod' : null}
          toast={fb.toast}
          ask={fb.ask}
          leaveRef={leaveOperator}
          imported={imported}
        />
      </div>
    );

  // The top reads 她 / the panel; a panel goes up to 总览, and 总览 to 主页.
  const panel = pane === 'chain' ? null : mmd ? t('common:nav.dance') : pane === 'manage' ? t('manage.all') : pane === 'look' ? t('common:nav.appearance')
    : pane === 'voice' ? t('common:nav.voice') : pane === 'persona' ? t('persona.title') : pane === 'motion' || pane === 'import' ? t('common:nav.motions') : t('common:nav.overview');
  const inner = mmd || (isPane(pane) && pane !== 'overview');
  // Where the stage stands, for the room's floor and rings (Stage.module.css): 总览 is the room's default span; the deck is the one the stage stands on.
  const stage = inner ? (scene.deck ? 'deck' : 'wide') : undefined;
  return (
    <div
      className={styles.page}
      data-page="character"
      data-stage-span={stage}
      data-compact={scene.compact || undefined}
      onDragOver={(e) => {
        if (!files(e)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
      onDrop={onDrop}
    >
      {/* The dance page stands on the flat light stage ground; the other sections in the training room. */}
      {mmd ? (
        <span className={styles.ground}>
          <Ground tone="stage" />
        </span>
      ) : (
        <TrainingRoom stage={her?.stage} />
      )}
      <EdgeDeco />
      {/* The shell draws the live preview in here: over the room, under every part of the page (usePreview.ts). 动作编排 covers
          the page and gives its timeline's stage cell instead. */}
      {pane !== 'chain' && <div className={styles.layer} data-preview-layer="" aria-hidden="true" />}
      {fb.node}
      {packages.node}
      {over && (
        <div className={styles.drop} data-theme="dark">
          <b>{t('importer.drop')}</b>
        </div>
      )}
      <PageHeaderSlot
        {...(name && panel ? { title: [name, panel] } : {})}
        {...(inner ? { up: { label: t('common:nav.overview'), go: () => navigate({ page: 'character' }) } } : {})}
        right={
          loading && (
            <span className={styles.loading} role="status">
              <Spinner label={t('common:status.loading')} />
            </span>
          )
        }
      />
      {(stateError || disconnected) && !loading && !empty && (
        <div className={styles.bars}>
          {stateError && (
            <ErrBar
              message={t('page.stateFailed', { reason: cs.error ? failure(cs.error).text : t('features:character.rendererNoResponse') })}
              {...(readAt != null ? { staleAt: readAt } : {})}
              onRetry={() => {
                fb.toast(t('page.rereading'));
                void cs.refetch();
              }}
            />
          )}
          {disconnected && (
            <PowerState
              state="unlinked"
              mode="block"
              title={t('page.agentd')}
              reason={t('page.agentdDown', { at: readAt != null ? t('page.recordedAt', { time: formatClock(readAt) }) : '' })}
              action={{ label: agentdRestart ? t('page.agentdRestarting') : t('common:actions.restartBackgroundService'), onClick: restartAgentd }}
            >
              {null}
            </PowerState>
          )}
        </div>
      )}
      <div className={styles.body}>{body}</div>
    </div>
  );
}

/** Puts URL demos (switching, switchfail, switch-confirm) into the switch flow once the roster is known. */
function useSwitchDemo(sw: ReturnType<typeof useSwitch>, demo: string | null, roster: Roster | undefined): boolean {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (done || !roster) return;
    setDone(true);
    const init = initialSwitch(demo, roster);
    if (init.phase !== 'idle') sw.set(init);
    const target = roster.find((c) => c.id === 'voice_a');
    const active = roster.find((c) => c.active);
    if (demo === 'switch-confirm' && target) sw.request(target, active?.id ?? '', active?.name);
  }, [roster, demo, done, sw]);
  return done || !roster;
}
