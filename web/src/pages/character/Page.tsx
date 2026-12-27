import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { ExportItem } from '../../bridge/character';
import type { CharacterProfile } from '../../domain';
import { bridgeFailure, failureLine, shellReason } from '../../domain/errorText';
import i18next from '../../i18n';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { FullWindow, PageHeaderSlot } from '../../shell/headerSlot';
import { Btn, CharacterArt, Icon, PageEmpty, ReadIssue, Spinner, Switch } from '../../ui';
import { GameSeg, Ground, TrainingRoom } from '../../ui/game';
import { readRunningTasks } from './api';
import { sizeText } from './labels';
import { useFeedback, usePageParams } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { MmdPage } from '../mmd/Page';
import { MotionGraph } from './graph/MotionGraph';
import { usePackageImport } from './PackageImport';
import { ExportRows } from './ExportRows';
import { freedOf } from './Manage';
import { isPane, Operator, OperatorSkel } from './Operator';
import { needsModel, type SceneReport } from './operatorScene';
import { currentOf, RUNTIME_DOWN, useHostCharacter } from '../../features/character/useHostCharacter';
import { PER_CHARACTER } from '../../data/characterSwitch';
import { ROSTER_KEY, useRoster } from '../../data/roster';
import { useMotionLibrary } from '../../features/character/useMotionLibrary';
import { useImportState } from '../../features/character/useImportState';
import type { NewOutfit } from './useOutfitImport';
import { pendingHead, useSwitch } from './useSwitch';
import styles from './Page.module.css';
import { SAVED_QUERY } from '../../data/settings';

type Roster = CharacterEntry[];

const NO_ROSTER: Roster = [];
const opFailure = (e: unknown) => {
  const { code, detail } = bridgeFailure(e);
  return failureLine({ code: code ?? '', detail: detail ?? undefined });
};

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
/** The batch uninstall confirm: the chosen characters as chips, then one 删除 | 保留 for all their memories (保留 unless switched). */
function BatchRows({ chosen, onChange }: { chosen: CharacterProfile[]; onChange: (forget: boolean) => void }) {
  const { t } = useTranslation(['character', 'common']);
  const [forget, setForget] = useState(false);
  const label = t('page.forgetAll', { count: chosen.length });
  return (
    <>
      <ul className={styles.chips} aria-label={t('page.chosen')}>
        {chosen.map((c) => (
          <li key={c.id}>
            <CharacterArt src={c.head} name={c.name} kind="head" w={22} h={22} />
            <b>{c.name}</b>
            <span>{c.outdated ? t('manage.tag.outdated') : c.damaged ? t('page.damaged') : c.bytes !== undefined ? sizeText(c.bytes) : ''}</span>
          </li>
        ))}
      </ul>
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
    </>
  );
}

/** How one uninstall went: `reason` is a failure's words. */
type Outcome = { removed: boolean; reason?: string };

export function CharacterPage() {
  const { t } = useTranslation(['character', 'common', 'features']);
  const fb = useFeedback();
  const params = usePageParams();
  const row = params.get('row');
  const view = params.get('view');
  const requested = params.get('pane');
  const bridge = getBridge();
  const host = useHostCharacter();

  const list = useRoster();
  // No catalog when the shell does not implement the op.
  const noCatalog = bridgeFailure(list.error).code === 'not_implemented';
  const roster = noCatalog ? NO_ROSTER : list.data;
  const inactive = host.known && host.current === null && host.avatar?.state === 'stopped' && !roster?.some((c) => c.active);
  const her = inactive ? undefined : currentOf(roster?.filter((c) => !c.damaged), host.current);
  const canRender = her?.renderEnabled !== false;
  const pane = !canRender && needsModel(requested) ? 'overview' : requested;
  const mmd = pane === 'mmd';
  const cur = her?.id ?? '';
  const name = roster?.find((c) => c.id === cur)?.name ?? '';
  const motions = useQuery({ queryKey: ['character', 'motions', cur], queryFn: () => getBridge().avatar.actions(), enabled: canRender && cur !== '' && host.shown === cur });
  const qc = useQueryClient();
  // On removal only reread the roster. The previous profile and motions can still be mounted after their package is gone.
  const refreshCharacters = (reloadCurrent = false) => {
    void qc.invalidateQueries({ queryKey: reloadCurrent ? ['character'] : ROSTER_KEY });
    void qc.invalidateQueries({ queryKey: SAVED_QUERY.queryKey });
  };
  const packRebuilt = () => {
    void motions.refetch();
    void qc.invalidateQueries({ queryKey: ['character', 'motion-graph'] });
  };
  const library = useMotionLibrary({ character: canRender ? cur : '', onChanged: packRebuilt });
  const motionsChanged = () => {
    packRebuilt();
    library.refetch();
  };
  // A motion dropped on the desktop imports without this page: its end rebuilt her pack too.
  const importing = useImportState();
  const motionRun = importing.running && importing.kind === 'motion';
  const wasMotionRun = useRef(motionRun);
  useEffect(() => {
    if (wasMotionRun.current && !motionRun) motionsChanged();
    wasMotionRun.current = motionRun;
  });
  const sw = useSwitch({
    runningTasks: readRunningTasks,
    ask: fb.ask,
    onDone: (c) => {
      host.confirm(c.id);
      for (const queryKey of PER_CHARACTER) void qc.invalidateQueries({ queryKey });
      fb.toast(t('page.switched', { name: c.name }));
    },
  });

  const avatarState = host.avatar?.state;
  const offline = canRender && avatarState != null && RUNTIME_DOWN.has(avatarState);
  const backoff = host.avatar?.backoff ?? null;
  const switching = host.switching || sw.state.phase === 'running';
  const [scene, setScene] = useState<SceneReport>({ deck: false, compact: false });
  // The same report again keeps the state, so the page and the operator under it do not draw again.
  const onScene = useCallback((s: SceneReport) => setScene((o) => (o.deck === s.deck && o.compact === s.compact ? o : s)), []);
  const empty = !noCatalog && list.data?.length === 0;
  const loading = !noCatalog && list.isPending;
  const restart = () =>
    void getBridge()
      .supervisor.restart('avatar')
      .then(
        () => fb.toast(t('page.restarting')),
        (e: unknown) => fb.toast(t('page.restartFailed', { reason: shellReason(e) }), { severity: 'danger' }),
      );
  // A package installed over hers keeps her id: what the page read of her is read again, and the operator starts anew.
  const [replaced, setReplaced] = useState(0);
  const [imported, setImported] = useState(0);
  const [newOutfit, setNewOutfit] = useState<NewOutfit | null>(null);
  const showOutfit = (o: NewOutfit | null) => {
    setNewOutfit(o);
    if (o) navigate({ page: 'character', pane: 'look' });
  };
  useEffect(() => {
    if (pane !== 'look') setNewOutfit(null);
  }, [pane]);
  const packages = usePackageImport(fb.toast, (ids) => {
    const reload = ids.includes(cur);
    refreshCharacters(reload || ids.length === 0);
    if (reload) setReplaced((n) => n + 1);
    else if (ids.length === 0) setImported((n) => n + 1);
  }, { current: her, onSwitch: (c) => (switching ? fb.toast(t('heads.switching'), { severity: 'warning' }) : sw.request(c, cur, name)),
    // 动作编排 stays open.
    onOutfit: pane === 'chain' ? undefined : showOutfit });
  const handed = params.get('import');
  useEffect(() => {
    if (handed) packages.take(handed);
  }, [handed]);
  const [over, setOver] = useState(false);
  const files = (e: DragEvent) => !noCatalog && e.dataTransfer.types.includes('Files');
  const onDrop = (e: DragEvent) => {
    if (!files(e)) return;
    e.preventDefault();
    setOver(false);
    if (switching) return fb.toast(t('heads.switching'), { severity: 'warning' });
    if (importing.running) return fb.toast(t('heads.importing'), { severity: 'warning' });
    packages.drop([...e.dataTransfer.files], pane === 'look');
  };
  const removeOne = (c: CharacterProfile, forget: boolean, more = false): Promise<Outcome> =>
    getBridge().character.removePackage(c.id, forget, more).then(
      (r): Outcome => {
        if (!r.ok) {
          if (r.reason === 'cancelled') return { removed: false };
          const reason = failureLine({ code: r.reason, detail: r.detail });
          return { removed: false, reason: r.forgotten ? t('page.forgottenOnly', { reason }) : reason };
        }
        return { removed: true };
      },
      (e: unknown) => ({ removed: false, reason: shellReason(e) }),
    );
  const removePackage = (c: CharacterProfile) => {
    const remove = (forget = false) =>
      void removeOne(c, forget).then((o) => {
        refreshCharacters();
        if (o.reason !== undefined) return fb.toast(t('page.removeFailed', { reason: o.reason }), { severity: 'danger' });
        if (o.removed) fb.toast(t('page.removed', { name: c.name }));
      });
    const last = roster?.length === 1;
    let forget = false;
    fb.ask({
      title: t('page.remove.title', { name: c.name }),
      alarm: t('page.remove.alarm', { count: 1 }),
      note: `${c.damaged && !c.outdated ? t('page.remove.damaged') : ''}${last ? t('page.remove.last') : c.id === cur ? t('page.remove.current') : ''}` || undefined,
      children: <ForgetRow name={c.name} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: t('page.remove.confirm'),
      onConfirm: () => remove(forget),
    });
  };
  const removePackages = (cs: CharacterProfile[]) => {
    if (cs.length === 1) return removePackage(cs[0]!);
    const freed = freedOf(cs);
    const all = roster?.length === cs.length;
    const withCur = cs.some((c) => c.id === cur);
    let forget = false;
    // One after another, hers last: the shell switches away from her once, to one who stays.
    const run = async () => {
      const order = [...cs.filter((c) => c.id !== cur), ...cs.filter((c) => c.id === cur)];
      const outcomes: Outcome[] = [];
      for (const c of order) outcomes.push(await removeOne(c, forget, outcomes.some((o) => o.removed)));
      refreshCharacters();
      const lines = outcomes.flatMap((o, i) => {
        return o.reason === undefined ? [] : [t('page.batch.sep', { line: t('page.batch.line', { name: order[i]!.name, reason: o.reason }) })];
      });
      const sum = t('page.batch.sum', { done: outcomes.filter((o) => o.removed).length, count: order.length, lines: lines.join('') });
      fb.toast(sum, lines.length > 0 ? { severity: 'danger' } : undefined);
    };
    fb.ask({
      title: t('page.batch.title', { count: cs.length }),
      alarm: t('page.remove.alarm', { count: cs.length }),
      note: t('page.batch.note', {
        freed: freed !== null ? t('page.batch.freed', { size: sizeText(freed) }) : '',
        more: `${cs.some((c) => c.damaged && !c.outdated) ? t('page.batch.damaged') : ''}${all ? t('page.batch.all') : withCur ? t('page.remove.current') : ''}`,
      }),
      children: <BatchRows chosen={cs} onChange={(on) => (forget = on)} />,
      danger: true,
      confirmLabel: t('page.batch.confirm', { count: cs.length }),
      onConfirm: () => void run(),
    });
  };
  const change = useQuery({ queryKey: ['character', 'last-change', list.dataUpdatedAt, motions.dataUpdatedAt], queryFn: () => getBridge().character.lastChange(),
    enabled: roster != null }).data;
  const undoChange = (id: string) =>
    void getBridge().character.undo(id).then(
      (r) => {
        if (!r.ok) fb.toast(t('page.undoFailed', { reason: failureLine({ code: r.reason, detail: r.detail }) }), { severity: 'danger' });
        else fb.toast(t('page.undone'));
        const reload = change?.characters.some((c) => c.id === cur && c.kind !== 'imported');
        if (reload) setReplaced((n) => n + 1);
        refreshCharacters(reload);
      },
      (e: unknown) => fb.toast(t('page.undoFailed', { reason: opFailure(e) }), { severity: 'danger' }),
    );
  const undo = change ? { run: () => undoChange(change.id), label: t(`manage.undo.${change.characters[0]!.kind}`, { name: change.characters.map((c) => c.name).join(' · '),
    size: sizeText(change.bytes), date: new Date(change.until * 1000).toLocaleDateString(i18next.language, { month: 'numeric', day: 'numeric' }) }) } : undefined;
  const exportPackage = async (c: CharacterProfile) => {
    const { character } = getBridge();
    const failed = (reason: string) => fb.toast(t('page.exportFailed', { reason }), { severity: 'danger' });
    const refused = (r: { reason: string; detail?: string }) => failed(failureLine({ code: r.reason, detail: r.detail }));
    try {
      const holds = await character.exportContents(c.id);
      if (!holds.ok) return refused(holds);
      const save = async (leftOut: ExportItem[]) => {
        const r = await character.exportPackage(c.id, leftOut.map(({ kind, id }) => ({ kind, id })));
        if (r.ok) fb.toast(t(holds.voice ? 'page.exportedNoVoice' : 'page.exported', { file: r.file }));
        else if (r.reason !== 'cancelled') refused(r);
      };
      if (holds.items.length === 0) return await save([]);
      let leftOut: ExportItem[] = [];
      fb.ask({
        title: t('manage.exportOf', { name: c.name }),
        note: t('page.export.note'),
        children: <ExportRows items={holds.items} onChange={(x) => (leftOut = x)} />,
        confirmLabel: t('manage.export'),
        onConfirm: () => void save(leftOut).catch((e: unknown) => failed(opFailure(e))),
      });
    } catch (e) {
      failed(opFailure(e));
    }
  };
  let body;
  // A failed reread keeps the roster it had, and the drafts with it.
  if (!roster) body = <OperatorSkel />;
  else if (empty)
    body = (
      <section className={styles.empty} aria-label={t('page.empty')} data-character-empty="">
        <PageEmpty mark={<Icon name="user" />} title={t('page.empty')}>
          <span className={styles.emptyKeys}>
            <Btn size="sm" variant="secondary" loading={packages.picking === 'files'} onClick={() => packages.start()} data-guide="char-import">
              {t('page.importOperator')}
            </Btn>
            {!bridge.capabilities.filesOrFolderPicker && (
              <Btn size="sm" variant="secondary" loading={packages.picking === 'folder'} onClick={() => packages.start(true)}>
                {t('page.importFolder')}
              </Btn>
            )}
            {undo && (
              <Btn size="sm" variant="secondary" onClick={undo.run}>
                {undo.label}
              </Btn>
            )}
          </span>
        </PageEmpty>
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
        <MmdPage
          key={replaced}
          shell={{
            pending: pendingHead(sw.state, switching),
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
          avatarFailure={!host.avatar?.code ? null : { code: host.avatar.code, detail: host.avatar.detail ?? undefined }}
          actions={motions.data ?? null}
          motionsUnread={motions.isError || offline}
          onMotionsChanged={motionsChanged}
          library={library}
          onImportPackage={packages.start}
          importPicking={packages.picking}
          onRebuild={packages.rebuild}
          onRemovePackage={removePackages}
          onExportPackage={(c) => void exportPackage(c)}
          undo={undo}
          pane={isPane(pane) ? pane : 'overview'}
          motionRow={(pane === 'motion' && row) || undefined}
          personaOpen={params.get('edit')}
          motionView={pane === 'motion' && view === 'switches' ? view : undefined}
          voiceTab={params.get('tab') === 'cfg' || row ? 'cfg' : undefined}
          toast={fb.toast}
          ask={fb.ask}
          imported={imported}
          newOutfit={newOutfit?.character === cur ? newOutfit : null}
          onNewOutfit={showOutfit}
        />
      </div>
    );

  const panel = pane === 'chain' ? null : mmd ? t('common:nav.dance') : pane === 'manage' ? t('manage.all') : pane === 'look' ? t('common:nav.appearance')
    : pane === 'voice' ? t('common:nav.voice') : pane === 'persona' ? t('persona.title') : pane === 'motion' ? t('common:nav.motions') : pane === 'generate' ? t('common:nav.generate') : pane === 'mocap' ? t('common:nav.mocap') : t('common:nav.overview');
  const inner = mmd || (isPane(pane) && pane !== 'overview');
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
      {mmd ? (
        <span className={styles.ground}>
          <Ground tone="stage" />
        </span>
      ) : (
        <TrainingRoom stage={her?.stage} silhouette={her?.silhouette} />
      )}
      {!noCatalog && <ReadIssue shell q={list} what={t('reads.list')} />}
      <ReadIssue shell q={motions} what={t('reads.motions')} />
      <ReadIssue shell q={library.list} what={t('reads.imported')} />
      {!her?.stage && <EdgeDeco />}
      {/* The shell draws the live preview in here: over the room, under every part of the page (usePreview.ts). 动作编排 covers
          the page and gives its timeline's stage cell instead. */}
      {pane !== 'chain' && <div className={styles.layer} data-preview-layer="" aria-hidden="true" />}
      {/* Her 3D stage is opaque: the ornaments lie on it. */}
      {her?.stage && <EdgeDeco />}
      {fb.node}
      {packages.node}
      {over && (
        <div className={styles.drop} data-theme="dark">
          <b>{t('importer.drop')}</b>
        </div>
      )}
      <PageHeaderSlot
        title={name && panel ? [name, panel] : undefined}
        up={inner ? { label: t('common:nav.overview'), go: () => navigate({ page: 'character' }) } : undefined}
        right={
          loading && (
            <span className={styles.loading} role="status">
              <Spinner label={t('common:status.loading')} />
            </span>
          )
        }
      />
      <div className={styles.body}>{body}</div>
    </div>
  );
}
