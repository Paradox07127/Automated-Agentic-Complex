import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { PackageCleanup } from '../../bridge/character';
import { formatClock, type CharacterProfile } from '../../domain';
import { CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, failureLine, parseFailure } from '../../domain/errorText';
import { useDemo } from '../../shell/demo';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { Btn, CharacterArt, ErrBar, Icon, Menu, Spinner, Switch } from '../../ui';
import { GameSeg, PowerState, TrainingRoom } from '../../ui/game';
import { failure, readRunningTasks, readState } from './api';
import { demo as slot } from './demoSlot';
import { pageNow, useFeedback, usePageParams, type Toast } from '../../features/character/feedback';
import { MmdPage } from '../mmd/Page';
import { MotionSettings } from './motions/MotionSettings';
import { usePackageImport } from './PackageImport';
import { bytesOf, sizeText } from './Manage';
import { isPane, Operator, OperatorSkel } from './Operator';
import type { SceneReport } from './operatorScene';
import { SWITCH_STAGES } from '../../features/character/tables';
import { currentOf, RUNTIME_DOWN, useHostCharacter, useMmdSync } from '../../features/character/useHostCharacter';
import { PER_CHARACTER } from '../../data/characterSwitch';
import { useMotionImport } from './useMotionImport';
import { useMotionLibrary } from '../../features/character/useMotionLibrary';
import { useImportState } from '../../features/character/useImportState';
import { useSwitch, type SwitchState } from './useSwitch';
import styles from './Page.module.css';
import { useAgentdConnection } from '../../data/agentdConnection';

type Roster = CharacterEntry[];

const NO_ROSTER: Roster = [];
/** Supervisor child states in which the avatar is not running. */
export const DOWN = /^(stopped|backoff|portInUse|failed)/;
const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
/** A rejected bridge call in one line. */
const opFailure = (e: unknown) => failureLine({ code: codeOf(e) ?? '', detail: (e as { detail?: string } | null)?.detail });

function reportUninstallCleanup(cleanup: PackageCleanup, label: string, toast: Toast, removed = false) {
  const prefix = removed ? `已卸载 ${label}，` : `${label} 的卸载清理，`;
  if (cleanup.stage === 'complete') return toast(`${prefix}普通记忆和状态已清理`);
  if (cleanup.stage === 'superseded') return toast(`${prefix}此轮清理授权已失效`, { severity: 'warning' });
  const status = cleanup.stage === 'state' ? '普通记忆已清理，状态仍待清理'
    : cleanup.stage === 'facts' ? '普通记忆清理未完成，状态仍待清理' : '清理进度尚未确认';
  const { id, intent } = cleanup;
  toast(prefix + status, {
    severity: 'danger', persistent: true,
    action: { label: '重试清理', onClick: () => void getBridge().character.removePackage({ id, intent }).then(
      (r) => r.cleanup ? reportUninstallCleanup(r.cleanup, label, toast) : toast(`${label} 的清理进度尚未确认`, { severity: 'danger' }),
      () => toast(`${label} 的清理进度尚未确认`, { severity: 'danger' }),
    ) },
  });
}

/** The uninstall confirm's 同时删除…的记忆和状态: off unless switched on. */
function ForgetRow({ name, onChange }: { name: string; onChange: (on: boolean) => void }) {
  const [on, setOn] = useState(false);
  const label = `同时删除 ${name} 的记忆和状态`;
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
  const [forget, setForget] = useState(false);
  const healthy = chosen.filter((c) => !c.damaged).length;
  const label = `同时删除这 ${healthy} 个角色的记忆和状态`;
  return (
    <>
      <ul className={styles.chips} aria-label="要卸载的角色">
        {chosen.map((c) => (
          <li key={c.id}>
            <CharacterArt src={c.head} kind="head" w={22} h={22} fallback={<Icon name="user" size={12} />} />
            <b>{c.name}</b>
            <span>{c.damaged ? '损坏' : c.bytes !== undefined ? sizeText(c.bytes) : ''}</span>
          </li>
        ))}
      </ul>
      {healthy > 0 && (
        <div className={styles.forget} data-batch="">
          <span aria-hidden="true">{label}</span>
          <GameSeg
            variant="setting"
            size="compact"
            label={label}
            value={forget ? 'forget' : 'keep'}
            options={[{ value: 'forget', label: '删除' }, { value: 'keep', label: '保留' }]}
            onChange={(v) => (setForget(v === 'forget'), onChange(v === 'forget'))}
          />
        </div>
      )}
    </>
  );
}

/** One line per character the batch did not remove cleanly. */
type Outcome = { removed: boolean; line?: string; danger?: boolean };

/** The `ok` demo opens with two unsaved switches, as the prototype does. */
const OK_SEED = { stretch: false, watch: true };

function initialSwitch(demo: string | null, roster: Roster | undefined): SwitchState {
  const target = roster?.find((c) => c.id === (demo === 'switchfail' ? slot.switchReject?.id : 'voice_a'));
  if (!target) return { phase: 'idle' };
  if (demo === 'switching') return { phase: 'running', target };
  if (demo === 'switchfail') return { phase: 'failed', target, stage: SWITCH_STAGES.indexOf(slot.switchReject!.stage), reason: slot.switchReject!.reason };
  return { phase: 'idle' };
}

/** 角色：训练场上的实机舞台。默认（`?pane=overview`）是总览，`?pane=manage` 是角色管理；`?pane=motion|chain|look|import|voice` 是外观、动作、声线的详情；她的状态曲线在诊断 › 行为决策。 */
export function CharacterPage() {
  const { state, demo } = useDemo();
  const fb = useFeedback();
  const params = usePageParams();
  const row = params.get('row');
  const pane = params.get('pane');
  // MMD is a pane of 角色 with its own stage and panel; the heads row's switch is the page's.
  const mmd = pane === 'mmd';
  const bridge = getBridge();
  const canAvatar = bridge.capabilities.avatar;
  const host = useHostCharacter(canAvatar);
  // A finished MMD sync changes her actions.
  useMmdSync(canAvatar);

  const list = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled: canAvatar });
  // Page clock of the last state read: where the curves stop when agentd goes away.
  const [readAt, setReadAt] = useState<number>();
  const cs = useQuery({
    queryKey: ['character', 'state'],
    queryFn: async () => {
      const s = await readState();
      setReadAt(pageNow());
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
      if (!closed) toast(`未能读取卸载清理进度：${opFailure(e)}`, { severity: 'danger' });
    });
    return () => { closed = true; };
  }, [canAvatar, conn.data, toast]);
  // No catalog when the shell has no avatar or does not implement the op.
  const noCatalog = !canAvatar || codeOf(list.error) === 'not_implemented';
  const roster = noCatalog ? NO_ROSTER : list.data;
  const inactive = host.known && host.current === null && host.avatar?.state === 'stopped' && !roster?.some((c) => c.active);
  const her = inactive ? undefined : currentOf(roster?.filter((c) => !c.damaged), host.current);
  const cur = her?.id ?? '';
  const name = roster?.find((c) => c.id === cur)?.name ?? '';
  const motions = useQuery({ queryKey: ['character', 'motions', cur], queryFn: () => getBridge().avatar.actions(), enabled: canAvatar && roster != null && host.shown != null });
  const qc = useQueryClient();
  // An imported motion added, renamed or removed rebuilt her pack: 编排 reads its graph and pools again.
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
    if (wasMotionRun.current && !motionRun) packRebuilt();
    wasMotionRun.current = motionRun;
  });
  // importMotion resolves once the restarted avatar is back, so its list has the new action.
  const motionImport = useMotionImport(() => getBridge().character.importMotion(), () => {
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
      fb.toast(`已切换到 ${c.name}`);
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
        () => fb.toast('正在重启角色进程…'),
        () => fb.toast('未能重启角色进程：角色渲染进程无响应', { severity: 'danger' }),
      );
  // A package installed over hers keeps her id: what the page read of her is read again, and the operator starts anew.
  const [replaced, setReplaced] = useState(0);
  const packages = usePackageImport(fb.toast, (ids) => {
    void qc.invalidateQueries({ queryKey: ['character'] });
    if (ids.includes(cur)) setReplaced((n) => n + 1);
  });
  const importPackage = () => packages.start(false);
  const removePackage = (c: CharacterProfile) => {
    const remove = (forget?: boolean) => void (c.damaged ? getBridge().character.removePackage({ id: c.id, damaged: true })
      : getBridge().character.removePackage(c.id, forget)).then(
      (r) => {
        if (!r.ok) {
          if (r.reason === 'cancelled') return;
          if (r.reason === CATALOG_SYNC_UNCONFIRMED) {
            void qc.invalidateQueries({ queryKey: ['character'] });
            return fb.toast(catalogSyncWarning(), { severity: 'warning', persistent: true });
          }
          return fb.toast(`卸载未完成：${failureLine(parseFailure(r.reason))}`, { severity: 'danger', persistent: true });
        }
        if (r.cleanup) reportUninstallCleanup(r.cleanup, c.name, fb.toast, true);
        else if (r.forgetFailed) fb.toast(`已卸载 ${c.name}，清理未完成`, { severity: 'danger', persistent: true });
        else fb.toast(`已卸载 ${c.name}`);
        void qc.invalidateQueries({ queryKey: ['character'] });
      },
      (e: unknown) => fb.toast(`卸载未完成：${opFailure(e)}`, { severity: 'danger' }),
    );
    if (c.damaged) return remove(); // the shell asks for this exact damaged package
    const last = roster?.length === 1;
    let forget = false;
    fb.ask({
      title: `卸载 ${c.name}？`,
      note: `角色包会从本机删除。${last ? '这是最后一个角色，卸载后桌面上不再显示角色。' : c.id === cur ? '卸载前会先切换到其他角色。' : ''}`,
      children: <ForgetRow name={c.name} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: '卸载',
      onConfirm: () => remove(forget),
    });
  };
  /** Removes one character for a batch and says how it went; the follow-up cleanup toasts are hers as for one. */
  const removeOne = (c: CharacterProfile, forget: boolean): Promise<Outcome> =>
    (c.damaged ? getBridge().character.removePackage({ id: c.id, damaged: true }) : getBridge().character.removePackage(c.id, forget)).then(
      (r): Outcome => {
        if (!r.ok) {
          if (r.reason === 'cancelled') return { removed: false };
          if (r.reason === CATALOG_SYNC_UNCONFIRMED) return { removed: false, line: `${c.name}：${catalogSyncWarning()}` };
          return { removed: false, line: `${c.name}：${failureLine(parseFailure(r.reason))}`, danger: true };
        }
        if (r.cleanup) reportUninstallCleanup(r.cleanup, c.name, fb.toast, true);
        else if (r.forgetFailed) return { removed: true, line: `${c.name}：已卸载，清理未完成`, danger: true };
        return { removed: true };
      },
      (e: unknown) => ({ removed: false, line: `${c.name}：${opFailure(e)}`, danger: true }),
    );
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
      const lines = outcomes.flatMap((o) => (o.line ? [`；${o.line}`] : []));
      const sum = `已卸载 ${outcomes.filter((o) => o.removed).length}/${order.length} 个角色${lines.join('')}`;
      if (outcomes.some((o) => o.danger)) fb.toast(sum, { severity: 'danger', persistent: true });
      else if (lines.length > 0) fb.toast(sum, { severity: 'warning', persistent: true });
      else fb.toast(sum);
    };
    fb.ask({
      title: `卸载 ${cs.length} 个角色？`,
      note: `角色包会从本机删除${freed !== null ? `，释放 ${sizeText(freed)}` : ''}。记忆只能一起保留或一起删除。${all ? '这是全部角色，卸载后桌面上不再显示角色。' : withCur ? '卸载前会先切换到其他角色。' : ''}`,
      children: <BatchRows chosen={cs} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: `卸载 ${cs.length} 个`,
      onConfirm: () => void run(),
    });
  };
  const exportPackage = (c: CharacterProfile) =>
    void getBridge()
      .character.exportPackage(c.id)
      .then(
        (r) => {
          if (!r.ok) return r.reason === 'cancelled' ? undefined : fb.toast(`导出未完成：${failureLine({ code: r.reason, detail: r.detail })}`, { severity: 'danger', persistent: true });
          fb.toast(`已导出到 ${r.file}${r.stripped > 0 ? `，本机导入的 ${r.stripped} 套外观没有导出` : ''}`);
        },
        (e: unknown) => fb.toast(`导出未完成：${opFailure(e)}`, { severity: 'danger' }),
      );
  // Her actions are read once she runs; a stopped renderer would leave the list loading.
  const motionsError = motions.isError ? (codeOf(motions.error) === 'not_implemented' ? '当前版本暂不支持该功能' : '角色渲染进程无响应')
    : offline && motions.data == null ? '角色进程未运行' : null;

  let body;
  if (loading) body = <OperatorSkel />;
  // A failed reread keeps the roster it had, and the drafts with it.
  else if (!roster) body = <ErrBar message="读取角色列表失败：角色目录不可用" onRetry={() => void list.refetch()} />;
  else if (empty)
    body = (
      <section className={styles.empty} aria-label="当前无可用角色" data-character-empty="">
        <Btn size="sm" variant="secondary" onClick={importPackage}>
          导入角色
        </Btn>
        {!bridge.capabilities.filesOrFolderPicker && (
          <Btn size="sm" variant="secondary" onClick={() => packages.start(true)}>
            导入文件夹
          </Btn>
        )}
      </section>
    );
  else if (mmd)
    body = (
      <div className={styles.sw}>
        {listError && <ErrBar message="读取角色列表失败：角色目录不可用，以下为上次缓存的数据" onRetry={() => void list.refetch()} />}
        <MmdPage
          key={replaced}
          shell={{
            // A switch from the tray has no target here: '' locks every head.
            pending: sw.state.phase === 'running' ? sw.state.target.id : switching ? '' : null,
            onPick: (c) => sw.request(c, cur, name),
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
        {listError && <ErrBar message="读取角色列表失败：角色目录不可用，以下为上次缓存的数据" onRetry={() => void list.refetch()} />}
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
          actions={canAvatar ? (motions.data ?? null) : []}
          motionsError={motionsError}
          onRetryMotions={() => void motions.refetch()}
          motionImport={motionImport}
          library={library}
          // ImportPane's 导入文件夹 passes `folder` through Operator.
          onImportPackage={packages.start}
          onRemovePackage={removePackages}
          onExportPackage={exportPackage}
          chains={<MotionSettings character={cur} switching={switching} offline={offline} toast={fb.toast} />}
          pane={isPane(pane) ? pane : 'overview'}
          {...(row && pane === 'motion' ? { motionRow: row } : {})}
          {...(pane === 'motion' && params.get('view') === 'generate' ? { motionView: 'generate' as const } : {})}
          // agentd's state of the character before a switch is not hers.
          charState={none || cs.data?.character_id !== cur ? null : (cs.data ?? null)}
          {...(demo === 'ok' ? { seed: OK_SEED } : {})}
          playing={demo === 'playing' ? 'nod' : null}
          toast={fb.toast}
          ask={fb.ask}
        />
      </div>
    );

  // Where the stage stands, for the room's floor and rings (Stage.module.css): 总览 is the room's default span; the deck is the one the stage stands on.
  const stage = mmd || (isPane(pane) && pane !== 'overview') ? (scene.deck ? 'deck' : 'wide') : undefined;
  return (
    <div className={styles.page} data-page="character" data-stage-span={stage} data-compact={scene.compact || undefined}>
      <TrainingRoom stage={her?.stage} />
      {/* The shell draws the live preview in here: over the room, under every part of the page (usePreview.ts). */}
      <div className={styles.layer} data-preview-layer="" aria-hidden="true" />
      {fb.node}
      {packages.node}
      <PageHeaderSlot
        sub={({ manage: '角色管理', look: '外观', motion: '动作', chain: '动作', voice: '声线', import: '导入', mmd: 'MMD' } as Record<string, string>)[pane ?? ''] ?? '总览'}
        right={
          <>
            {loading && (
              <span className={styles.loading} role="status">
                <Spinner label="读取中" />
              </span>
            )}
            {!noCatalog && (
              <Menu
                label="更多"
                icon="more"
                align="right"
                items={[
                  {
                    kind: 'item',
                    label: '重新读取角色目录',
                    onSelect: () => void list.refetch().then((r) => {
                      if (r.isError) fb.toast('角色列表刷新失败，请重试', { severity: 'danger' });
                      else fb.toast(`已重新读取 │ ${r.data?.length ?? 0} 个角色`);
                    }),
                  },
                ]}
              />
            )}
          </>
        }
      />
      {(stateError || disconnected) && !loading && !empty && (
        <div className={styles.bars}>
          {stateError && (
            <ErrBar message={`读取角色状态失败：${cs.error ? failure(cs.error).text : '角色渲染进程无响应'}`} {...(readAt != null ? { staleAt: readAt } : {})} onRetry={() => void cs.refetch().then(() => fb.toast('正在重新读取…'))} />
          )}
          {disconnected && (
            <PowerState
              state="unlinked"
              mode="block"
              title="后台服务"
              reason={`后台服务已断开，当前显示断开前的角色状态与参数${readAt != null ? `（记录时间：${formatClock(readAt)}）` : ''}`}
              action={{ label: '重启后台服务', onClick: () => void getBridge().supervisor.restart('agentd').then(() => fb.toast('正在重新连接后台服务…')) }}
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
