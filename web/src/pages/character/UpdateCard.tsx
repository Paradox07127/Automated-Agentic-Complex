// The card on 总览 after her package was updated, until the user closes it: what the new version changed of what the user had changed.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type ChainLinks } from '../../bridge';
import { del, get, put, readBreezeReferences, readBreezeVoice, readCharacterVoice, readVoiceBinding, readVoiceReference, seg } from '../../bridge/agentd';
import type { BehaviorMotionEditsResponse, CharacterBindingResponse, CharacterUpdateResponse } from '../../bridge/agentd-routes.generated';
import type { LibraryChange } from '../../bridge/character';
import { ROSTER_KEY } from '../../data/roster';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { usePlugins } from '../../shell/plugins';
import { Btn, IconBtn, MoreLines } from '../../ui';
import { failText } from './BreezeVoice';
import { readGraph } from './graph/graph';
import { triggerName } from './graph/layout';
import { oftenOf, type Pool } from './graph/pools';
import { failed } from './operatorScene';
import { usePcmPlayer } from './usePcmPlayer';
import styles from './UpdateCard.module.css';

type Update = NonNullable<CharacterUpdateResponse['update']>;
type Both = Update['both'][number];
type Added = Update['added'][number];
type Kind = Both['kind'];

/** Rows a section shows before its 展开. */
const FEW = 5;
/** Seconds one clip of a motion runs into the next in the preview. */
const BLEND_S = 0.25;

const updateKey = (character: string) => ['character', 'update', character];
export const useUpdate = (character: string, enabled: boolean) =>
  useQuery({ queryKey: updateKey(character), queryFn: () => get<CharacterUpdateResponse>(`/characters/${seg(character)}/update`).then((r) => r.update), enabled }).data ?? null;

const without = <T extends object>(from: T, keys: readonly string[]): T => Object.fromEntries(Object.entries(from).filter(([k]) => !keys.includes(k))) as T;

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `now` with what a save made of `before` into `after` taken back; what the user changed again since stays. */
function takeBack<T extends object>(now: T, before: T, after: T): T {
  const out = { ...now } as Record<string, unknown>, was = before as Record<string, unknown>, made = after as Record<string, unknown>;
  for (const key of new Set([...Object.keys(was), ...Object.keys(made)])) {
    const [at, old, next] = [out[key], was[key], made[key]];
    if (same(old, next)) continue;
    if (record(old) || record(next)) out[key] = takeBack(at ?? {}, old ?? {}, next ?? {});
    else if (same(at, next)) {
      if (key in was) out[key] = old;
      else delete out[key];
    }
  }
  return out as T;
}

/** What came of a save: what takes each part of it back, and what of it she does not play, in words. */
interface Saved {
  back: ((saved: Saved) => Promise<unknown>)[];
  refused: string[];
}

/** Saves what `edit` makes of the user's own. */
async function change<T extends object>(saved: Saved, read: () => Promise<T>, write: (to: T, saved: Saved) => Promise<unknown>, edit: (own: T) => T) {
  const before = await read();
  const after = edit(before);
  await write(after, saved);
  saved.back.push(async (undone) => write(takeBack(await read(), before, after), undone));
}

/** Drops the user's own of every one of `rows`, which puts the new version's in its place, through the saves their own pages use. */
async function takeTheirs(character: string, packageKey: string, rows: Both[], saved: Saved) {
  const of = <K extends Kind>(kind: K) => rows.filter((r): r is Extract<Both, { kind: K }> => r.kind === kind);
  const chains = of('link');
  if (chains.length > 0) {
    await change(
      saved,
      () => get<BehaviorMotionEditsResponse>(`/behavior/motion_edits?character_id=${seg(character)}`).then((r): ChainLinks => r.chain_links),
      (links) => getBridge().avatar.motionChain.apply({ character, package_key: packageKey, links, edits: [] }),
      (own) => {
        const links = { ...own };
        for (const r of chains) {
          links[r.clip] = without(links[r.clip] ?? {}, r.fields);
          if (Object.keys(links[r.clip]!).length === 0) delete links[r.clip];
        }
        return links;
      },
    );
  }
  // After the links: which motions a scene takes depends on them.
  const motions = of('motion');
  if (motions.length > 0) await setWeights(character, packageKey, motions.map((r) => ({ ...r, weight: r.theirs })), saved);
  const [fields, temper] = [of('persona'), of('temper')];
  if (fields.length + temper.length > 0) {
    await change(
      saved,
      () => get<CharacterBindingResponse>(`/characters/${seg(character)}/binding`).then((r) => r.persona.overrides),
      (overrides) => put(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }),
      (own) => {
        const overrides = without(own, fields.map((r) => r.field));
        if (overrides.temper) {
          const named = (part: string) => temper.filter((r) => r.part === part).map((r) => r.field);
          const kept = without(overrides.temper, named('scale'));
          if (kept.reactions) kept.reactions = without(kept.reactions, named('reactions'));
          if (kept.likes) kept.likes = without(kept.likes, named('likes'));
          overrides.temper = without(kept, (['reactions', 'likes'] as const).filter((part) => Object.keys(kept[part] ?? {}).length === 0));
          if (Object.keys(overrides.temper).length === 0) delete overrides.temper;
        }
        return overrides;
      },
    );
  }
  const clips = of('voice');
  if (clips.some((r) => r.service === 'gsv_cpp')) {
    await change(
      saved,
      () => readCharacterVoice(character).then((r) => r.tuning),
      (tuning) => put(`/characters/${seg(character)}/voice`, { tuning }),
      (own) => ({ ...own, reference_id: null }),
    );
  } else if (clips.length > 0) {
    const plain = clips.find((r) => r.use === ''), emotions = clips.filter((r) => r.use !== '');
    const voice = await readVoiceBinding(character);
    // Without a choice she speaks in the user's own recordings before her package's.
    const recorded = voice !== null && (await readBreezeReferences(character, voice.language)).some((r) => r.source === 'user');
    await change(
      saved,
      () => readBreezeVoice(character).then((r) => r.tuning),
      (tuning) => put(`/characters/${seg(character)}/voice/breeze`, { tuning }),
      (own) => ({
        ...own,
        ...(plain && { reference_id: recorded ? plain.theirs : null }),
        emotion_references: { ...without(own.emotion_references ?? {}, emotions.map((r) => r.use)), ...(recorded && Object.fromEntries(emotions.map((r) => [r.use, r.theirs]))) },
      }),
    );
  }
}

/** Takes back each part of a save on its own; those that fail stay in `undone` for another try. */
async function giveBack(back: Saved['back'], undone: Saved) {
  const failures: unknown[] = [];
  for (const give of back) {
    await give(undone).catch((e: unknown) => {
      failures.push(e);
      undone.back.push(give);
    });
  }
  if (failures.length > 0) throw failures[0];
}

/** Sets how often her triggers draw a clip; null takes it out. */
async function setWeights(character: string, packageKey: string, rows: (Pick<Added, 'scene' | 'clip' | 'name'> & { weight: number | null })[], saved: Saved) {
  const { motionOverrides } = getBridge().avatar;
  const scenes = new Set(rows.map((r) => r.scene.key));
  const read = async () => {
    const { pools, blend_in } = await motionOverrides.get(character);
    // A scene the user changed nothing of is not among the overrides: it plays as her package has it.
    const shown = [...scenes].every((key) => pools[key]) ? [] : ((await readGraph(character))?.pools ?? []);
    const own = Object.fromEntries([...scenes].map((key) => [key, shown.find((p) => p.key === key)?.clips ?? []]));
    return { blend_in, pools: Object.fromEntries(Object.entries({ ...own, ...pools }).map(([key, has]) => [key, Object.fromEntries(has.map((e) => [e.clip, e.weight]))])) };
  };
  const write = async ({ blend_in, pools }: Awaited<ReturnType<typeof read>>, { refused }: Saved) => {
    const { adjusted } = await motionOverrides.set(character, packageKey, { blend_in, pools: Object.fromEntries(Object.entries(pools).map(([key, has]) => [key, Object.entries(has).map(([clip, weight]) => ({ clip, weight }))])) });
    for (const a of adjusted) {
      if (a.kind !== 'pool') continue;
      const row = rows.find((r) => r.scene.key === a.key && (a.reason === 'unknown_pool' || a.clip === r.clip));
      if (!row) continue;
      refused.push(a.reason === 'unknown_pool' ? i18next.t('motions:pool.adjusted') : i18next.t('motions:graph.wontPlay', { name: row.name, pool: sceneOf(row), reason: i18next.t(`motions:pool.refused.${a.reason}`) }));
    }
  };
  await change(saved, read, write, (own) => {
    const pools = { ...own.pools };
    for (const { scene: { key }, clip, weight } of rows) pools[key] = { ...without(pools[key]!, [clip]), ...(weight !== null && { [clip]: weight }) };
    return { ...own, pools };
  });
}

interface UpdateCardProps {
  character: string;
  name: string;
  update: Update;
  /** The look she wore last, while her package lacks it. */
  lostLook: string | undefined;
  /** The last change to the library, which 撤销更新 takes back. */
  change: LibraryChange | null;
  onUndo: () => void;
  /** Why nothing of her can be changed now; null when it can. */
  blocked: string | null;
  toast: Toast;
}

export function UpdateCard({ character, name, update: u, lostLook, change, onUndo, blocked, toast }: UpdateCardProps) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const player = usePcmPlayer();
  const { voice } = usePlugins();
  const asked = useRef(0);
  const { stop } = player;
  useEffect(() => {
    if (voice) return;
    asked.current++;
    stop();
  }, [voice, stop]);
  const [busy, setBusy] = useState(false);
  const [compared, setCompared] = useState<string | null>(null);
  const why = { disabled: busy || blocked !== null, ...(blocked !== null && { disabledReason: blocked }) };

  /** `done`: what the notice with 撤销 says. */
  const save = (what: string, done: string, run: (saved: Saved) => Promise<unknown>) => {
    const saved: Saved = { back: [], refused: [] };
    const undo = () => saved.back.length > 0 && { action: { label: t('common:actions.undo'), onClick: () => save(t('common:actions.undo'), '', (undone) => giveBack(saved.back, undone)) } };
    setBusy(true);
    void run(saved)
      .then(
        () => {
          if (saved.refused.length > 0) toast([...new Set(saved.refused)].join('\n'), { severity: 'warning', ...undo() });
          else if (saved.back.length > 0) toast(done, { ...undo() });
        },
        (e: unknown) => toast(t('scene.failed', { what, reason: failText(e) }), { severity: 'danger', ...undo() }),
      )
      .then(() => {
        for (const key of ['motion-overrides', 'motion-graph', 'motions', 'persona', 'voice']) void qc.invalidateQueries({ queryKey: ['character', key, character] });
        void qc.invalidateQueries({ queryKey: ROSTER_KEY });
        return qc.invalidateQueries({ queryKey: updateKey(character) });
      })
      .finally(() => setBusy(false));
  };
  const take = (rows: Both[]) => save(t('update.take'), t('update.taken'), (saved) => takeTheirs(character, u.package_key, rows, saved));
  const leaveOut = (rows: Added[]) => save(t('update.leaveOut'), t('update.leftOut'), (saved) => setWeights(character, u.package_key, rows.map((r) => ({ ...r, weight: null })), saved));
  const close = () => {
    setBusy(true);
    void del(`/characters/${seg(character)}/update?version=${encodeURIComponent(u.version)}`)
      .then(
        () => qc.invalidateQueries({ queryKey: updateKey(character) }),
        (e: unknown) => toast(t('scene.failed', { what: t('update.close'), reason: failText(e) }), { severity: 'danger' }),
      )
      .finally(() => setBusy(false));
  };
  const show = (row: { name: string; play: string[] }) => (
    <IconBtn
      icon="play"
      size="sm"
      label={t('update.show', { name: row.name })}
      {...why}
      onClick={() => void getBridge().avatar.preview.sequence({ clips: row.play, blend_s: row.play.slice(1).map(() => BLEND_S) }).catch(failed(t('update.show', { name: row.name }), toast))}
    />
  );
  const listen = (whose: 'mine' | 'theirs', clip: string) => (
    <Btn
      size="xs"
      variant="ghost"
      icon={player.at === clip ? 'stop' : 'play'}
      disabled={!voice}
      disabledReason={t('voice.pluginOff')}
      onClick={() => {
        const n = ++asked.current;
        if (player.at === clip) return player.stop();
        readVoiceReference(character, clip).then(
          (r) => void (n === asked.current && player.play(clip, r.pcm_base64, r.sample_rate)),
          (e: unknown) => void (n === asked.current && toast(t('scene.failed', { what: t('breeze.play'), reason: failText(e) }), { severity: 'danger' })),
        );
      }}
    >
      {t(`update.whose.${whose}`)}
    </Btn>
  );

  /** A conflict as its row says it: what it is, its name, the user's beside the new version's, and what shows the difference. */
  const told = (r: Both): { kind: string; title: string; said: string; try?: ReactNode; under?: ReactNode } => {
    const sides = (mine: string, theirs: string) => t('update.sides', { mine, theirs });
    if (r.kind === 'motion') return { kind: t('common:nav.motions'), title: `${sceneOf(r)} · ${r.name}`, said: sides(...oftenWords(r.mine, r.theirs ?? 0)), try: show(r) };
    if (r.kind === 'link') {
      const parts = [...new Set(r.fields.map((f) => (f === 'hold_seconds' ? 'hold' : 'next')))];
      return { kind: t('common:nav.motions'), title: r.name, said: t('update.kept.link', { what: parts.map((f) => t(`update.link.${f}`)).join(t('breeze.usesJoin')) }), try: show(r) };
    }
    if (r.kind === 'persona') {
      const open = compared === r.field;
      return {
        kind: t('persona.title'), title: t(`persona.fields.${r.field}`), said: t('update.kept.persona'),
        try: <Btn size="xs" variant="ghost" pressed={open} aria-expanded={open} onClick={() => setCompared(open ? null : r.field)}>{t('update.compare')}</Btn>,
        under: open && (
          <dl className={styles.compare}>
            {(['mine', 'theirs'] as const).map((whose) => (
              <div key={whose}>
                <dt>{t(`update.whose.${whose}`)}</dt>
                <dd>{r[whose].map((line, i) => <p key={i}>{line}</p>)}</dd>
              </div>
            ))}
          </dl>
        ),
      };
    }
    if (r.kind === 'temper') return { kind: t('persona.title'), title: temperName(r), said: sides(temperValue(r, r.mine), temperValue(r, r.theirs)) };
    return { kind: t('update.voice'), title: useName(r.use), said: t('update.kept.voice'), try: <>{listen('mine', r.mine)}{listen('theirs', r.theirs)}</> };
  };

  const taken = change?.characters.find((c) => c.id === character && c.kind === 'updated');
  const together = change?.characters.filter((c) => c.id !== character).map((c) => c.name) ?? [];
  const gone = u.gone.filter((r) => r.kind !== 'outfit' || r.id === lostLook);
  const quiet = u.motions + u.scenes === 0 && !u.persona;
  return (
    <section className={styles.card} data-update-card="" data-g="detail" aria-label={t('update.title', { name, version: u.version })}>
      <h2 className={styles.title}>{t('update.title', { name, version: u.version })}</h2>
      <p className={styles.news}>
        {u.motions > 0 && <span>{t('update.news.motions', { count: u.motions })}</span>}
        {u.scenes > 0 && <span>{t('update.news.scenes', { count: u.scenes })}</span>}
        {u.persona && <span>{t('update.news.persona')}</span>}
        {quiet && <span>{t('update.news.small')}</span>}
        <span>{t('update.news.kept')}</span>
      </p>
      <div className={styles.body}>
        <Section title={t('update.both')} rows={u.both} all={<Btn size="xs" variant="secondary" {...why} onClick={() => take(u.both)}>{t('update.takeAll')}</Btn>}>
          {(r) => {
            const row = told(r);
            return (
              <Row key={keyOf(r)} {...row}>
                <Btn size="xs" variant="ghost" {...why} onClick={() => take([r])}>{t('update.take')}</Btn>
              </Row>
            );
          }}
        </Section>
        <Section title={t('update.gone')} rows={gone}>
          {(r) =>
            r.kind === 'motion' ? (
              <Row key={r.name} kind={t('common:nav.motions')} title={r.name} said={t(r.off ? 'update.lost.off' : 'update.lost.motion')} />
            ) : r.kind === 'scene' ? (
              <Row key={`scene ${r.scene.key}`} kind={t('common:nav.motions')} title={sceneOf(r)} said={t('update.lost.scene')} />
            ) : r.kind === 'outfit' ? (
              <Row key={`outfit ${r.id}`} kind={t('common:nav.appearance')} title={r.name} said={t('update.lost.outfit')} />
            ) : (
              <Row key={`voice ${r.use}`} kind={t('update.voice')} title={useName(r.use)} said={t('update.lost.voice')} />
            )
          }
        </Section>
        <Section title={t('update.added')} rows={u.added} all={u.added.length > 1 && <Btn size="xs" variant="ghost" {...why} onClick={() => leaveOut(u.added)}>{t('update.leaveAllOut')}</Btn>}>
          {(r) => (
            <Row key={keyOf(r)} kind={t('common:nav.motions')} title={`${sceneOf(r)} · ${r.name}`} try={show(r)}>
              <Btn size="xs" variant="ghost" {...why} onClick={() => leaveOut([r])}>{t('update.leaveOut')}</Btn>
            </Row>
          )}
        </Section>
      </div>
      <footer className={styles.foot}>
        {taken?.version && (
          <>
            <Btn size="sm" variant="ghost" {...why} onClick={onUndo}>{t('update.back', { version: taken.version })}</Btn>
            <span>
              {t('update.until', { date: new Date(change!.until * 1000).toLocaleDateString(i18next.language, { month: 'long', day: 'numeric' }) })}
              {together.length > 0 && <> {t('update.together', { names: together.join(t('breeze.usesJoin')) })}</>}
            </span>
          </>
        )}
        <Btn size="sm" variant="primary" tail={false} disabled={busy} onClick={close}>{t('update.close')}</Btn>
      </footer>
    </section>
  );
}

function Section<T>({ title, rows, all, children }: { title: string; rows: T[]; all?: ReactNode; children: (row: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  return (
    <section className={styles.section} aria-label={title}>
      <div className={styles.head}>
        <h3>{title}</h3>
        <span>{rows.length}</span>
        {all}
      </div>
      <ul>{(open ? rows : rows.slice(0, FEW)).map(children)}</ul>
      {rows.length > FEW && <MoreLines total={rows.length} open={open} onToggle={() => setOpen(!open)} />}
    </section>
  );
}

function Row({ kind, title, said, try: tried, under, children }: { kind: string; title: string; said?: string; try?: ReactNode; under?: ReactNode; children?: ReactNode }) {
  return (
    <li className={styles.row}>
      <span className={styles.kind}>{kind}</span>
      <b>{title}</b>
      {said && <span className={styles.said}>{said}</span>}
      <span className={styles.keys}>
        {tried}
        {children}
      </span>
      {under}
    </li>
  );
}

const sceneOf = (r: Pick<Added, 'scene'>) => triggerName({ ...r.scene, clips: [], locked: null } as unknown as Pool);

const keyOf = (r: Both | Added) =>
  r.kind === 'motion' ? `motion ${r.scene.key} ${r.clip}` : r.kind === 'link' ? `link ${r.clip}` : r.kind === 'persona' ? `persona ${r.field}` : r.kind === 'temper' ? `temper ${r.part} ${r.field}` : `voice ${r.use}`;

/** How often she does a motion, on the scale of 动作编排's slider. */
function oftenWord(weight: number) {
  const often = weight > 0 ? oftenOf(weight) : 0;
  return i18next.t(`character:update.often.${often === 0 ? 'never' : often < 3 ? 'hardly' : often < 4.5 ? 'seldom' : often <= 5.5 ? 'usual' : often <= 7 ? 'often' : 'most'}`);
}
function oftenWords(mine: number, theirs: number): [string, string] {
  const [a, b] = [oftenWord(mine), oftenWord(theirs)];
  return [a, a !== b ? b : i18next.t(`character:update.often.${theirs > mine ? 'more' : 'less'}`)];
}

type TemperRow = Extract<Both, { kind: 'temper' }>;
const word = (key: string) => i18next.t(`character:${key}` as 'character:temper.joy');
const temperName = ({ part, field }: TemperRow) => word(part === 'scale' ? `temper.${field}` : part === 'reactions' ? `temper.reaction.${field}` : `temper.like.${field}`);
function temperValue({ part, field }: TemperRow, value: string | number | null) {
  if (part === 'reactions') return value === null ? word('temper.hers') : word(`breeze.emotion.${value}`);
  const hundredths = Math.round(Number(value ?? 1) * 100);
  return part === 'scale' && field === 'energy' ? `${hundredths}` : `${hundredths}%`;
}
const useName = (use: string) => (use ? word(`breeze.emotion.${use}`) : word('breeze.plain'));
