import { useMutation, useMutationState, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import type { DailiesResponse } from '../../../bridge/agentd-routes.generated';
import { reread } from '../../../data/queryClient';
import { openHelp } from '../../../features/help';
import i18next, { tKey } from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { settled } from '../../../shell/toast';
import { Btn, Field, Fold, ReadIssue, Select, SRow, StatusTag, Switch } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { stamp } from '../../memory/model';
import { DAILIES_QUERY, type DailiesChange, failure, readDailyRuns, runDailies, saveDailies } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';

type Game = DailiesResponse['game'];
type Arknights = DailiesResponse['arknights'];
type Now = DailiesResponse[Game];
type Tasks = NonNullable<Now['run']>['tasks'];

const RELEASES = 'https://github.com/MaaEnd/MaaEnd/releases/latest';
const GAMES: Game[] = ['endfield', 'arknights'];
const ROW = { endfield: 'dailiesEndfield', arknights: 'dailiesArknights' } as const;
const PROGRAM = { endfield: 'MaaEnd', arknights: 'maa-cli' } as const;
const FOLDER: ReadonlySet<string | null> = new Set(['no_folder', 'not_found']);
const PROGRAM_WHY: ReadonlySet<string | null> = new Set(['no_program', 'not_found', 'not_maa', 'no_core']);
/** In the order agentd does them. */
const TASKS = ['Recruit', 'Infrast', 'Mall', 'Fight', 'Award'] as const;
const SERVERS = ['Official', 'Bilibili', 'txwy', 'YoStarEN', 'YoStarJP', 'YoStarKR'] as const;
const WITH_ADDRESS: ReadonlySet<string> = new Set(['PlayCover', 'ADB']);
const POLL_MS = 2000;
const CHANGE = ['settings', 'dailies', 'change'];

/** agentd's answer to a write, over a read still on its way that may hold the old state. */
const put = (qc: QueryClient, now: DailiesResponse) => qc.cancelQueries(DAILIES_QUERY).then(() => void qc.setQueryData(DAILIES_QUERY.queryKey, now));

/** What a change under way makes of the settings. A picked file is a handle, so its row waits for the answer. */
const laid = (d: DailiesResponse, { game, tell_progress = d.tell_progress, ...set }: DailiesChange) => {
  const plain = Object.fromEntries(Object.entries(set).filter(([key]) => key !== 'folder' && key !== 'program'));
  return { ...d, game, tell_progress, [game]: { ...d[game], ...plain } };
};

/** The row where the user sees to what keeps a game from starting; null for a refusal no row can mend. */
function rowFor(game: Game, code: string): string | null {
  if (game === 'endfield') return FOLDER.has(code) ? 'dailiesFolder' : code === 'already_open' || code === 'open_failed' ? null : 'dailiesConfig';
  return PROGRAM_WHY.has(code) ? 'maaProgram' : code === 'config_gone' ? 'maaConfig' : code === 'no_playcover' ? 'maaConnection' : null;
}

function whyText(game: Game, code: string): string | null {
  const key = `settingsGroups:dailies.cannot.${game}.${code}`;
  if (!i18next.exists(key)) return null;
  const why = tKey(key), at = rowFor(game, code);
  return at ? i18next.t('settingsGroups:dailies.blocked', { why, row: labelOf(at) }) : i18next.t('settingsGroups:dailies.refused', { why });
}

function runText(run: NonNullable<Now['run']>, program: string): string {
  if (run.stop_asked) return i18next.t('settingsGroups:dailies.stopping');
  if (run.state !== 'running' || run.total === 0) return i18next.t(`settingsGroups:dailies.${run.state === 'opening' ? 'opening' : 'preparing'}`, { program });
  const at = run.tasks.findIndex((task) => task.state === 'running');
  return at < 0 ? i18next.t('settingsGroups:dailies.between', { done: run.done, total: run.total })
    : i18next.t('settingsGroups:dailies.doing', { name: run.tasks[at]!.name, at: at + 1, total: run.total });
}

function lastText({ state, tasks, at }: NonNullable<Now['last']>, program: string): string {
  const missed = tasks.filter((task) => task.state !== 'succeeded').length;
  const kind = state === 'failed' && missed === 0 ? 'failedEmpty' : state === 'stopped' && tasks.every((task) => task.state === 'pending') ? 'stoppedEmpty' : state;
  return i18next.t(`settingsGroups:dailies.result.${kind}`, { when: stamp(at * 1000, Date.now()), count: tasks.length, missed, done: tasks.length - missed, program });
}

/** One write at a time, so the last answer holds them all, and a start has what was set before it. */
const IN_TURN = { id: 'dailies' };

/** Starts and stops one game. */
function useRun(game: Game) {
  const qc = useQueryClient();
  return useMutation({
    scope: IN_TURN,
    mutationFn: (action: 'start' | 'stop') => runDailies(game, action),
    onSuccess: (now) => put(qc, now),
    // The page showed a state that is no longer so.
    onError: () => reread(qc, DAILIES_QUERY),
  });
}

function TaskList({ game, tasks, over }: { game: Game; tasks: Tasks; over: boolean }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <div>
      {tasks.map(({ name, state }, i) => {
        // Contact was lost while it was under way.
        const shown = over && state === 'running' ? 'unknown' : state;
        return <SRow key={i} id={`dailies-${game}-${i}`} title={name} control={<StatusTag state={shown} label={t(`dailies.task.${shown}`)} />} />;
      })}
    </div>
  );
}

/** A game's first row: what it is at, its key, and how each task went. `problem`: why it cannot start. */
function GameRow({ id, game, now, problem, act }: { id: string; game: Game; now: Now | undefined; problem: string | null; act: ReturnType<typeof useRun> }) {
  const { t } = useTranslation('settingsGroups');
  const program = PROGRAM[game];
  const run = now?.run ?? null, last = now?.last ?? null;
  const starting = act.isPending && act.variables === 'start' && !run;
  const stopping = run !== null && (run.stop_asked || (act.isPending && act.variables === 'stop'));
  const code = act.error instanceof AgentdCallError && act.error.status === 409 ? act.error.code : null;
  // A start or an end since then, asked for in chat or its own, says more.
  const passed = act.variables === 'stop' ? !run : !!run || (last?.at ?? 0) * 1000 > act.submittedAt;
  const refused = !act.error || passed || code === 'running' || code === 'not_running' ? null
    : (code && whyText(game, code)) || t(act.variables === 'stop' ? 'dailies.notStopped' : 'dailies.refused', { why: failure(act.error).text });
  const blocked = problem && whyText(game, problem);
  const text = !now ? undefined : run && !refused ? runText(run, program) : starting ? t('dailies.starting')
    : refused ?? blocked ?? (last ? lastText(last, program) : t('dailies.ready'));
  const bad = !starting && (refused || (!run && (blocked || (last && last.state !== 'succeeded' && last.state !== 'stopped'))));
  const tasks = (run ?? last)?.tasks ?? [];
  return (
    <SetRow
      id={id}
      title={labelOf(id)}
      desc={text}
      {...(bad && { descTone: refused ? 'bad' as const : 'attention' as const })}
      keepDesc
      control={run ? (
        <Btn size="sm" variant="secondary" loading={stopping} onClick={() => act.mutate('stop')}>{t(stopping ? 'dailies.stopping' : 'dailies.stop')}</Btn>
      ) : (
        <Btn size="sm" variant="primary" loading={starting} disabled={!now || problem !== null} disabledReason={blocked ?? ''} onClick={() => act.mutate('start')}>{t('dailies.start')}</Btn>
      )}
    >
      {tasks.length > 0 ? (
        <Fold id={id} label={t(run ? 'dailies.progress' : 'dailies.results')} count={tasks.length}>
          <TaskList game={game} tasks={tasks} over={!run} />
        </Fold>
      ) : null}
    </SetRow>
  );
}

/** 游戏日常's rows: which game, then only that one's: start and stop, the user's own program for it and what that does. */
export function DailiesRows() {
  const { t } = useTranslation('settingsGroups');
  const { model, agentdOff } = useSettings();
  const enabled = usePlugins().game_dailies && !agentdOff;
  const qc = useQueryClient();
  const q = useQuery({ ...DAILIES_QUERY, enabled });
  const running = !!(q.data?.endfield.run || q.data?.arknights.run);
  const follow = useQuery({
    queryKey: [...DAILIES_QUERY.queryKey, 'runs'], enabled: enabled && running, refetchInterval: POLL_MS,
    queryFn: async ({ signal }) => {
      const runs = await readDailyRuns(), was = qc.getQueryData(DAILIES_QUERY.queryKey)!;
      signal.throwIfAborted(); // put() cancelled it for a newer state
      if (GAMES.some((game) => was[game].run && !runs[game])) await qc.invalidateQueries({ queryKey: DAILIES_QUERY.queryKey, exact: true });
      else qc.setQueryData(DAILIES_QUERY.queryKey, { ...was, endfield: { ...was.endfield, run: runs.endfield }, arknights: { ...was.arknights, run: runs.arknights } });
      return runs;
    },
  });
  // The programs may have been set up, or a run begun in chat, since the window was last in front; the query itself sees only the page hidden and shown.
  useEffect(() => {
    if (!enabled) return;
    const look = () => void qc.invalidateQueries(DAILIES_QUERY);
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [qc, enabled]);
  const acts = { endfield: useRun('endfield'), arknights: useRun('arknights') };
  const notSaved = (id: string, e: unknown) =>
    model.notify({ message: t('see.notSaved', { label: labelOf(id), error: failure(e).text }), severity: 'danger', about: [id] });
  const change = useMutation({
    mutationKey: CHANGE,
    scope: IN_TURN,
    mutationFn: ({ body }: { id: string; body: DailiesChange }) => saveDailies(body),
    onSuccess: async (now, { id, body: { game } }) => {
      await put(qc, now);
      if (acts[game].isError) acts[game].reset();
      settled([id]);
      model.flash(id);
    },
    onError: (e, { id }) => notSaved(id, e),
  });
  const pending = useMutationState({ filters: { mutationKey: CHANGE, status: 'pending' }, select: (m) => m.state.variables as { id: string; body: DailiesChange } });
  const saving = (id: string) => pending.some((c) => c.id === id);
  const save = (id: string, body: DailiesChange) => change.mutate({ id, body });
  const pick = async (id: string, picked: () => Promise<DailiesChange | null>) => {
    try {
      const body = await picked();
      if (body) save(id, body);
    } catch (e) {
      notSaved(id, e);
    }
  };
  const pickFolder = () => pick('dailiesFolder', async () => {
    const folder = await getBridge().files.pickFolder({ purpose: 'dailies_folder' });
    return folder && { game: 'endfield', folder };
  });
  const pickProgram = () => pick('maaProgram', async () => {
    const program = await getBridge().files.pickFile({ purpose: 'maa_program' });
    return program && { game: 'arknights', program };
  });

  const d = enabled && q.data ? pending.reduce((was, c) => laid(was, c.body), q.data) : undefined;
  const mine = d?.endfield, ark = d?.arknights, game = d?.game ?? 'endfield';

  const folder = mine?.folder, problem = mine?.problem ?? null;
  const folderBad = FOLDER.has(problem), configBad = problem !== null && !folderBad;
  const configs = (mine?.configs ?? []).map((value) => ({ value, label: value }));
  const config = mine?.config ?? '';
  // One that MaaEnd no longer has stays shown, with the reason under it.
  if (!configs.some((o) => o.value === config)) configs.unshift({ value: config, label: config || t('dailies.pick') });

  const arkWhy = ark?.problem ?? null;
  const programBad = PROGRAM_WHY.has(arkWhy);
  const lists = [{ value: '', label: t('dailies.maa.standard') }, ...(ark?.configs ?? []).map((value) => ({ value, label: value }))];
  const list = ark?.config ?? '';
  if (!lists.some((o) => o.value === list)) lists.push({ value: list, label: list });
  const standard = list === '';
  // maa-cli has no PlayCover for this server; a list of the user's own says its server itself.
  const noPlayCover = standard && ark?.server === 'Bilibili';
  const clash = noPlayCover && ark.connection === 'PlayCover';
  const set = (id: string, change: Partial<Pick<Arknights, 'config' | 'tasks' | 'stage' | 'server' | 'connection' | 'address'>>) => save(id, { game: 'arknights', ...change });
  const text = (id: string, key: 'stage' | 'address', placeholder: string): ReactNode => (
    <Field
      key={ark?.[key]}
      label={labelOf(id)}
      size="inline"
      placeholder={placeholder}
      defaultValue={ark?.[key]}
      disabled={!ark}
      onBlur={(e) => e.currentTarget.value.trim() !== ark?.[key] && set(id, { [key]: e.currentTarget.value.trim() })}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
  return (
    <>
      {enabled && <ReadIssue q={running && follow.isError ? follow : q} what={labelOf('plugins.game_dailies')} />}
      <SetRow
        id="dailiesGame"
        title={labelOf('dailiesGame')}
        desc={t('dailies.gameDesc')}
        control={<GameSeg label={labelOf('dailiesGame')} value={game} width="auto" options={GAMES.map((value) => ({ value, label: labelOf(ROW[value]) }))} disabled={!d} onChange={(value) => save('dailiesGame', { game: value as Game })} />}
      />
      <SetRow
        id="dailiesProgress"
        title={labelOf('dailiesProgress')}
        desc={t('dailies.progressDesc')}
        info={t('dailies.progressTip')}
        control={<Switch checked={d?.tell_progress ?? false} label={labelOf('dailiesProgress')} disabled={!d} onChange={(tell_progress) => save('dailiesProgress', { game, tell_progress })} />}
      />
      {game === 'endfield' ? (
        <>
          <GameRow id="dailiesEndfield" game="endfield" now={mine} problem={problem} act={acts.endfield} />
          <SetRow
            id="dailiesFolder"
            title={labelOf('dailiesFolder')}
            desc={!mine ? undefined : !folder ? t('dailies.folderDesc') : problem === 'not_found' ? t('dailies.problem.not_found', { folder }) : folder}
            {...(problem === 'not_found' && { descTone: 'bad' as const, keepDesc: true })}
            control={
              <>
                <Btn size="sm" variant="secondary" onClick={() => void getBridge().open.url(RELEASES).catch((e: unknown) => model.notify({ message: failure(e).text, severity: 'danger' }))}>{t('dailies.site')}</Btn>
                <Btn size="sm" variant="secondary" loading={saving('dailiesFolder')} disabled={!mine} onClick={() => void pickFolder()}>{t('dailies.choose')}</Btn>
              </>
            }
          />
          <SetRow
            id="dailiesConfig"
            title={labelOf('dailiesConfig')}
            desc={configBad ? t(`dailies.problem.${problem as 'no_config'}`) : t('dailies.configDesc')}
            {...(configBad && { descTone: 'attention' as const, keepDesc: true })}
            control={<Select label={labelOf('dailiesConfig')} value={config} options={configs} disabled={!mine || mine.configs.length === 0} disabledReason={folderBad ? t('dailies.folderFirst') : undefined} onChange={(name) => name && save('dailiesConfig', { game: 'endfield', config: name })} />}
          />
        </>
      ) : (
        <>
          <GameRow id="dailiesArknights" game="arknights" now={ark} problem={arkWhy} act={acts.arknights} />
          <SetRow
            id="maaProgram"
            title={labelOf('maaProgram')}
            desc={!ark ? undefined : programBad ? t(`dailies.maa.problem.${arkWhy as 'no_program'}`, { program: ark.program }) : ark.program}
            {...(programBad && { descTone: 'attention' as const, keepDesc: true })}
            control={
              <>
                <Btn size="sm" variant="secondary" onClick={() => openHelp({ entryId: 'game-dailies' })}>{t('dailies.maa.install')}</Btn>
                {ark?.picked && <Btn size="sm" variant="secondary" disabled={saving('maaProgram')} onClick={() => save('maaProgram', { game: 'arknights', program: null })}>{t('dailies.maa.auto')}</Btn>}
                <Btn size="sm" variant="secondary" loading={saving('maaProgram')} disabled={!ark} onClick={() => void pickProgram()}>{t('dailies.maa.file')}</Btn>
              </>
            }
          />
          <SetRow
            id="maaConfig"
            title={labelOf('maaConfig')}
            desc={arkWhy === 'config_gone' ? t('dailies.maa.configGone') : t(standard ? 'dailies.maa.standardDesc' : 'dailies.maa.ownDesc')}
            {...(arkWhy === 'config_gone' && { descTone: 'attention' as const, keepDesc: true })}
            control={<Select label={labelOf('maaConfig')} value={list} options={lists} disabled={!ark} onChange={(name) => set('maaConfig', { config: name || null })} />}
          />
          {standard && (
            <>
              <SetRow id="maaTasks" title={labelOf('maaTasks')} desc={t('dailies.maa.tasksDesc')} control={null}>
                {TASKS.map((task) => {
                  const name = t(`dailies.maa.tasks.${task}`);
                  return (
                    <SRow
                      key={task}
                      id={`maa-${task}`}
                      title={name}
                      control={<Switch checked={ark?.tasks.includes(task) ?? false} label={name} disabled={!ark} onChange={(next) => set('maaTasks', { tasks: TASKS.filter((x) => (x === task ? next : ark!.tasks.includes(x))) })} />}
                    />
                  );
                })}
              </SetRow>
              <SetRow id="maaStage" title={labelOf('maaStage')} desc={t('dailies.maa.stageDesc')} control={text('maaStage', 'stage', t('dailies.maa.stageHint'))} />
              <SetRow
                id="maaServer"
                title={labelOf('maaServer')}
                desc={t('dailies.maa.serverDesc')}
                control={<Select label={labelOf('maaServer')} value={ark?.server ?? ''} options={SERVERS.map((value) => ({ value, label: t(`dailies.maa.server.${value}`) }))} disabled={!ark} onChange={(server) => set('maaServer', { server: server as Arknights['server'] })} />}
              />
            </>
          )}
          <SetRow
            id="maaConnection"
            title={labelOf('maaConnection')}
            desc={clash ? t('dailies.maa.noPlayCover') : ark && t(`dailies.maa.connectionDesc.${ark.connection}`)}
            {...(clash && { descTone: 'attention' as const, keepDesc: true })}
            control={
              <Select
                label={labelOf('maaConnection')}
                value={ark?.connection ?? ''}
                options={(ark?.connections ?? []).map((value) => (value === 'PlayCover' && noPlayCover
                  ? { value, label: t('dailies.maa.playCoverOff'), off: t('dailies.maa.noPlayCover') }
                  : { value, label: t(`dailies.maa.connection.${value}`) }))}
                disabled={!ark}
                onChange={(connection) => set('maaConnection', { connection: connection as Arknights['connection'] })}
              />
            }
          />
          {ark && WITH_ADDRESS.has(ark.connection) && (
            <SetRow id="maaAddress" title={labelOf('maaAddress')} desc={t('dailies.maa.addressDesc')} control={text('maaAddress', 'address', t('dailies.maa.addressHint'))} />
          )}
        </>
      )}
    </>
  );
}
