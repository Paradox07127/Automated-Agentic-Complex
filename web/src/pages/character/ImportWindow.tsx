// The import window's faces: what the chosen files are and what is asked before they are imported, the running import, the character it made.
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { HeldFile, HeldKind, HeldModel, ImportInspection, PackageCandidate, PackageRelation } from '../../bridge/character';
import { parseFailure } from '../../domain/errorText';
import { cancelConversion, installing, useConversion } from '../../features/character/conversion';
import { importPct, importStageLabel, useImportState } from '../../features/character/useImportState';
import i18next, { pronounOf } from '../../i18n';
import { getBridge } from '../../bridge';
import { getPlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, CharacterArt, Field, Fold, KV, Pill, Select, Switch } from '../../ui';
import { FactCells, GameSeg, LoadBar, PanelHead, Pop } from '../../ui/game';
import { baseReason, formatText, importReason, leftOutGroups, licenseText, originText, type ImportFailure } from './importText';
import { sizeText, voiceLanguage } from './labels';
import { CODE_NAME, PROFILE_CHIPS, PROFILE_KEYS } from './profileLabels';
import styles from './PackageImport.module.css';

/** An inspection that answered. `own`: the installed characters made from the user's own models; null when the roster could not be read. */
export type Held = Pick<Extract<ImportInspection, { ok: true }>, 'task' | 'files' | 'packages'>;
type Readable = Exclude<PackageCandidate, { error: string }>;

/** What the user set for one file: `as` the kind it is imported as; for a model its name, whose motions and light it takes, and
 *  whether they said they may use one whose author forbids changes. */
export interface FileChoice { as: HeldKind | null; name: string; base: string; mine: boolean }
export interface Choices { replace: Record<number, boolean>; files: Record<number, FileChoice> }

/** What 导入 starts: the packages in one call, then each file on its own, the dances last. */
export interface ImportPlan {
  items: { index: number; replace: boolean }[];
  files: { file: HeldFile; choice: FileChoice }[];
}

const NAME_MAX = 64;
const letters = (s: string) => [...new Intl.Segmenter().segment(s)].map((x) => x.segment);
/** The shell's rule for a character's name (motionTitle). */
const nameOk = (name: string) => {
  const n = letters(name.trim()).length;
  return n >= 1 && n <= NAME_MAX;
};
const stem = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/(.)\.[^.]*$/, '$1');

/** Whether a package has the 覆盖 switch: one whose id is installed, unless it is the same package, which the install skips. */
const replaceable = (c: PackageCandidate) => !('error' in c) && c.relation !== 'new' && c.relation !== 'same';

export const firstChoice = (f: HeldFile): FileChoice => ({
  as: f.kind,
  name: letters(f.model?.info.name?.trim() || stem(f.model?.member ?? f.file)).slice(0, NAME_MAX).join(''),
  base: f.model?.base ?? '',
  mine: false,
});

/** 覆盖 at first: on for a newer package only, and never over a character made from the user's own model. */
export const firstChoices = ({ files, packages }: Held): Choices => ({
  replace: Object.fromEntries(packages.filter(replaceable).map((c) => [c.index, !('error' in c) && c.relation === 'newer' && !c.ownModel])),
  files: Object.fromEntries(files.map((f) => [f.index, firstChoice(f)])),
});

/** Why 覆盖 starts off for a package that is not newer. */
const note = (r: PackageRelation) =>
  r === 'older' || r === 'same_version_different_content' || r === 'damaged' ? i18next.t(`character:packages.relation.${r}`) : null;

/** What replacing the installed package keeps of the user's imports; null when they imported nothing into it. */
const importsNote = ({ outfits, motions }: { outfits: number; motions: number }) => {
  const parts = [
    outfits > 0 ? i18next.t('character:packages.kept.outfits', { count: outfits }) : null,
    motions > 0 ? i18next.t('character:packages.kept.motions', { count: motions }) : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? i18next.t('character:packages.kept.text', { parts: parts.join(i18next.t('character:packages.kept.join')) }) : null;
};

/** Why a package is not imported as things stand; null when it is. */
const packageOff = (c: PackageCandidate, replace: boolean): string | null =>
  'error' in c ? i18next.t('character:packages.nothing') : c.relation === 'same' ? i18next.t('character:importer.same')
    : replaceable(c) && !replace ? (note(c.relation) ?? i18next.t('character:packages.nothing')) : null;

const noBase = () => i18next.t('character:importer.noBase');
/** No installed character can lend the model its motions. */
const baseless = (f: HeldFile, c: FileChoice) => c.as === 'model' && f.error === null && c.base === '';

/** The first-run guide's window: it adds characters only. */
export const inGuide = () => getBridge().surface === 'onboarding';

/** Why a file is not imported as things stand; null when it is. `who`: the current character's name. */
function fileOff(f: HeldFile, c: FileChoice, who: string | null): string | null {
  if (c.as === null) return importReason(f.error ?? { code: 'unsupported_model:unreadable' }).text;
  if (c.as !== 'model' && inGuide()) return i18next.t('character:importer.later');
  if (c.as === 'dance') return getPlugins().dance ? null : offReason('dance');
  if (c.as !== 'model') return who === null ? i18next.t('character:importer.noCharacter') : null;
  if (f.error) return importReason(f.error).text;
  if (c.base === '') return f.model?.bases?.length ? noBase() : i18next.t('features:character.modelImport.no_base');
  if (!nameOk(c.name)) return i18next.t('features:character.motionImport.bad_title');
  return f.model?.info.mayChange === false && !c.mine ? i18next.t('features:character.modelImport.not_permitted') : null;
}

const planOf = ({ files, packages }: Held, choices: Choices, who: string | null): ImportPlan => {
  const chosen = files.map((file) => ({ file, choice: choices.files[file.index]! })).filter(({ file, choice }) => fileOff(file, choice, who) === null);
  return {
    items: packages.filter((c) => packageOff(c, choices.replace[c.index] === true) === null).map((c) => ({ index: c.index, replace: replaceable(c) })),
    files: [...chosen.filter((x) => x.choice.as !== 'dance'), ...chosen.filter((x) => x.choice.as === 'dance')],
  };
};

const NONE = '—';
/** A value that may take several lines in a KV row. */
const long = (text: string | null | undefined) => <span className={styles.long}>{text || NONE}</span>;
const versions = (c: Readable) =>
  c.installedVersion === null ? c.incomingVersion : i18next.t('character:packages.version', { from: c.installedVersion, to: c.incomingVersion });

/** Whom a package is about, for 「她是谁」 and 「换成她」. */
export const genderOf = (c: Readable) => {
  const value = c.about?.profile.find((f) => f.label === '性别')?.value;
  return value === '女' ? 'female' as const : value === '男' ? 'male' as const : undefined;
};

/** Why a file cannot be imported and what to do, with the tool's own words when ours do not name the cause. */
function Reason({ failure }: { failure: ImportFailure }) {
  const { text, raw } = importReason(failure);
  return (
    <div className={styles.reason} role="alert">
      <p>{text}</p>
      {raw && <code>{raw}</code>}
    </div>
  );
}

function Who({ art, name, tags }: { art: ReactNode; name: ReactNode; tags: ReactNode }) {
  return (
    <div className={styles.who}>
      {art}
      <div className={styles.names}>
        {name}
        <span className={styles.tags}>{tags}</span>
      </div>
    </div>
  );
}

function ReplaceRow({ c, on, onChange, size }: { c: Readable; on: boolean; onChange: (on: boolean) => void; size?: 'sm' }) {
  const { t } = useTranslation('character');
  const action = c.relation === 'damaged' ? t('packages.repair') : t('packages.replace');
  return (
    <span className={styles.act}>
      <span aria-hidden="true">{action}</span>
      <Switch {...(size ? { size } : {})} checked={on} label={t('packages.switch', { action, name: c.name })} onChange={onChange} />
    </span>
  );
}

const replaceNote = (c: Readable, on: boolean) =>
  [note(c.relation), c.ownModel ? i18next.t('character:packages.own') : null, ...(on ? [importsNote(c.installedImports), c.chainsLost ? i18next.t('character:packages.chainsLost') : null] : [])].filter(Boolean).join(i18next.t('character:packages.noteJoin'));

/** A package before it is installed: everything it says of its character. */
function PackageView({ c, on, onReplace }: { c: Readable; on: boolean; onReplace: (on: boolean) => void }) {
  const { t } = useTranslation(['character', 'common']);
  const a = c.about;
  const field = (label: string) => a?.profile.find((f) => f.label === label)?.value ?? '';
  const cells = PROFILE_CHIPS.filter((label) => field(label) && !(label === CODE_NAME && field(label) === c.name));
  const why = replaceable(c) ? replaceNote(c, on) : c.relation === 'same' ? t('importer.same') : '';
  return (
    <div className={styles.view} data-package={c.index} data-relation={c.relation}>
      <Who
        art={<CharacterArt src={a?.head ?? undefined} name={c.name} kind="head" w={88} h={88} />}
        name={<b className={styles.big}>{c.name}</b>}
        tags={
          <>
            {field('英文名') && <span className={styles.en}>{field('英文名')}</span>}
            <Pill tone="neutral">{t('importer.kind.package')}</Pill>
            {c.relation === 'new' && <Pill tone="attention">{t('packages.new')}</Pill>}
          </>
        }
      />
      {(why || replaceable(c)) && (
        <div className={styles.ask}>
          <p>{why}</p>
          {replaceable(c) && <ReplaceRow c={c} on={on} onChange={onReplace} />}
        </div>
      )}
      {cells.length > 0 && <FactCells items={cells.map((label) => ({ label: t(`profile.${PROFILE_KEYS[label]}`), value: field(label) }))} />}
      <KV
        look="pop"
        items={[
          { key: t('name.version'), value: long(versions(c)) },
          ...(a
            ? [
                { key: t('importer.fields.size'), value: sizeText(a.bytes) },
                { key: t('importer.fields.looks'), value: long(a.appearances.map((x) => x.name ?? x.id).join(t('packages.kept.join'))) },
                { key: t('importer.fields.motions'), value: t('importer.motions', { count: a.motions }) },
                { key: t('importer.fields.expressions'), value: t('importer.expressions', { count: a.expressions }) },
                { key: t('importer.fields.voice'), value: long(a.voiceLanguages.map(voiceLanguage).join(t('packages.kept.join'))) },
                ...(a.origin ? [{ key: t('importer.fields.origin'), value: long(originText(a.origin)) }] : []),
              ]
            : []),
        ]}
      />
      {a && (
        <section className={styles.sec}>
          <PanelHead look="bar" title={t('importer.fields.who', { ta: pronounOf(genderOf(c)) })} />
          <p className={styles.persona}>{a.persona || NONE}</p>
        </section>
      )}
    </div>
  );
}

interface FileViewProps {
  file: HeldFile;
  choice: FileChoice;
  onChoice: (c: Partial<FileChoice>) => void;
  onMember: (member: string) => void;
  /** Another model file of the archive is being read. */
  reading: boolean;
  /** The current character's name. */
  who: string | null;
  /** The installed character the model makes again. */
  rebuild: string | null;
}

/** Names the installed characters apart: two of one name get their ids. */
const baseOptions = (bases: NonNullable<HeldModel['bases']>) =>
  bases.map((b) => ({
    value: b.id,
    label: bases.some((o) => o !== b && o.name === b.name) ? `${b.name} (${b.id})` : b.name,
    ...(b.usable ? {} : { off: baseReason(b.reason, b.lacks) }),
  }));

/** The parts of a model that are not used, by what they are. */
function LeftOut({ codes }: { codes: readonly string[] }) {
  const { t } = useTranslation('character');
  return codes.length === 0 ? null : (
    <Fold label={t('importer.fields.leftOut')} count={codes.length}>
      <dl className={styles.left}>
        {leftOutGroups(codes).map(({ what, names }) => (
          <div key={what}>
            <dt>{what}</dt>
            <dd>{names}</dd>
          </div>
        ))}
      </dl>
    </Fold>
  );
}

/** The model files of an archive by name, those of one name by their whole path. */
const memberOptions = (members: readonly string[]) => {
  const names = members.map((m) => m.slice(m.lastIndexOf('/') + 1)), seen = new Set<string>(), twice = new Set<string>();
  for (const name of names) (seen.has(name) ? twice : seen).add(name);
  return members.map((m, i) => ({ value: m, label: twice.has(names[i]!) ? m : names[i]! }));
};

/** The user's own model: what the file says of it, what is asked for it, and — for what no model has. */
function ModelView({ file, model, choice, onChoice, onMember, reading, rebuild }: FileViewProps & { model: HeldModel }) {
  const { t } = useTranslation(['character', 'features']);
  const { info, body } = model;
  const read = file.error === null;
  const missing = [...new Set(model.missingTextures)];
  const fields = [
    { key: t('importer.fields.author'), value: long(info.author) },
    { key: t('name.version'), value: long(info.version) },
    { key: t('importer.fields.license'), value: long(licenseText(info)) },
    ...(read
      ? [
          { key: t('importer.fields.expressions'), value: t('importer.expressions', { count: body.expressions }) },
          { key: t('importer.fields.swings'), value: t(body.swings ? 'importer.swings' : 'importer.still') },
        ]
      : []),
    { key: t('importer.fields.size'), value: sizeText(model.bytes) },
    ...(read ? (['profile', 'voice', 'persona'] as const).map((k) => ({ key: k === 'persona' ? t('persona.title') : t(`importer.fields.${k}`), value: NONE })) : []),
  ];
  return (
    <>
      <Who
        art={<CharacterArt src={info.thumbnail ?? undefined} name={read ? choice.name : (info.name ?? file.file)} kind="head" w={88} h={88} />}
        name={
          rebuild !== null || !read ? (
            <b className={styles.big}>{rebuild ?? info.name ?? file.file}</b>
          ) : (
            <Field label={t('importer.fields.name')} value={choice.name} autoComplete="off" spellCheck={false} disabled={reading}
              invalid={!nameOk(choice.name)} error={t('features:character.motionImport.bad_title')} onChange={(name) => onChoice({ name })} />
          )
        }
        tags={
          <>
            {file.also.length === 0 && <Pill tone="neutral">{t('importer.kind.model')}</Pill>}
            <Pill tone="neutral">{formatText(model.format)}</Pill>
          </>
        }
      />
      {model.members.length > 1 && (
        <div className={styles.pick}>
          <span aria-hidden="true">{t('importer.fields.member')}</span>
          <Select label={t('importer.fields.member')} value={model.member} disabled={reading} options={memberOptions(model.members)} onChange={onMember} />
        </div>
      )}
      {file.error && <Reason failure={file.error} />}
      {read && info.mayChange === false && (
        <div className={styles.ask} data-tone="warn">
          <p>{t('features:character.modelImport.not_permitted')}</p>
          <span className={styles.act}>
            <span aria-hidden="true">{t('importer.mine')}</span>
            <Switch checked={choice.mine} label={t('importer.mine')} onChange={(mine) => onChoice({ mine })} />
          </span>
        </div>
      )}
      {read && (model.bases?.length ? (
        <div className={styles.pick}>
          <span aria-hidden="true">{t('importer.fields.base')}</span>
          <Select label={t('importer.fields.base')} value={choice.base} disabled={reading} options={baseOptions(model.bases)} onChange={(base) => onChoice({ base })} />
        </div>
      ) : (
        <div className={styles.ask} data-tone="warn">
          <p>{t('features:character.modelImport.no_base')}</p>
        </div>
      ))}
      {read && model.bases?.length && !model.bases.some((b) => b.usable) ? (
        <div className={styles.ask} data-tone="warn">
          <p>{noBase()}</p>
        </div>
      ) : null}
      <KV look="pop" items={fields} />
      {missing.length > 0 && (
        <Fold label={t('importer.fields.missing')} count={missing.length} defaultOpen>
          <ul className={styles.files}>{missing.map((n) => <li key={n}>{n}</li>)}</ul>
        </Fold>
      )}
      <LeftOut codes={model.leftOut} />
      {info.comment && (
        <Fold label={t('importer.fields.comment')}>
          <p className={styles.comment}>{info.comment}</p>
        </Fold>
      )}
    </>
  );
}

function FileView(p: FileViewProps) {
  const { t } = useTranslation('character');
  const { file, choice, onChoice } = p;
  const kinds = [file.kind, ...file.also].filter((k) => k !== null);
  const off = choice.as === 'dance' || inGuide() ? fileOff(file, choice, p.who) : null;
  return (
    <div className={styles.view} data-file={file.index} data-kind={choice.as ?? 'none'}>
      {file.also.length > 0 && (
        <div className={styles.pick}>
          <span aria-hidden="true">{t('importer.fields.as')}</span>
          <GameSeg label={t('importer.fields.as')} width={280} value={choice.as ?? ''} options={kinds.map((k) => ({ value: k, label: t(`importer.kind.${k}`) }))}
            onChange={(as) => onChoice({ as: as as HeldKind })} />
        </div>
      )}
      {choice.as === 'model' && file.model ? <ModelView {...p} model={file.model} />
        : choice.as === null || choice.as === 'model' ? (
          <>
            <b className={styles.big}>{file.file}</b>
            <Reason failure={file.error!} />
          </>
        ) : (
          <>
            {file.also.length === 0 && <Pill tone="neutral">{t(`importer.kind.${choice.as}`)}</Pill>}
            <b className={styles.big}>{file.file}</b>
            {off && <p className={styles.note}>{off}</p>}
            {choice.as !== 'dance' && !inGuide() && <KV look="pop" items={[{ key: t('importer.fields.to'), value: long(p.who) }]} />}
          </>
        )}
    </div>
  );
}

export interface ImportWindowProps {
  held: Held;
  choices: Choices;
  onChoices: (c: Choices) => void;
  /** Why the last start failed. */
  failure: ImportFailure | null;
  reading: boolean;
  who: string | null;
  rebuild: string | null;
  onMember: (index: number, member: string) => void;
  onStart: (plan: ImportPlan) => void;
  onCancel: () => void;
  /** Opens the panel for another file. */
  onPick: () => void;
}

/** 导入窗的确认：一个文件直接摊开；几个文件一行一个，点名字看详情。 */
export function ImportWindow(p: ImportWindowProps) {
  const { t } = useTranslation(['character', 'common', 'features']);
  const { held, choices, onChoices, who } = p;
  const [open, setOpen] = useState<string | null>(null);
  const replaceOf = (c: PackageCandidate) => choices.replace[c.index] === true;
  const setReplace = (c: PackageCandidate, on: boolean) => onChoices({ ...choices, replace: { ...choices.replace, [c.index]: on } });
  const setFile = (f: HeldFile, c: Partial<FileChoice>) => onChoices({ ...choices, files: { ...choices.files, [f.index]: { ...choices.files[f.index]!, ...c } } });
  const entries = [
    ...held.packages.map((c) => ({
      id: `p${c.index}`, name: 'error' in c ? c.file : c.name, off: packageOff(c, replaceOf(c)), baseless: false, bad: 'error' in c,
      view: 'error' in c ? (
        <div className={styles.view} data-package={c.index} data-relation="error">
          <b className={styles.big}>{c.file}</b>
          <Reason failure={parseFailure(c.error)} />
        </div>
      ) : <PackageView c={c} on={replaceOf(c)} onReplace={(on) => setReplace(c, on)} />,
      row: 'error' in c ? <PackageRow key={`p${c.index}`} c={c} /> : (
        <PackageRow key={`p${c.index}`} c={c} on={replaceOf(c)} onReplace={(on) => setReplace(c, on)} onOpen={() => setOpen(`p${c.index}`)} />
      ),
    })),
    ...held.files.map((f) => {
      const choice = choices.files[f.index]!;
      const off = fileOff(f, choice, who);
      return {
        id: `f${f.index}`, name: p.rebuild ?? (choice.as === 'model' ? choice.name : f.file), off, baseless: baseless(f, choice), bad: choice.as === null || (choice.as === 'model' && f.error !== null),
        view: <FileView file={f} choice={choice} onChoice={(c) => setFile(f, c)} onMember={(m) => p.onMember(f.index, m)} reading={p.reading} who={who} rebuild={p.rebuild} />,
        row: <FileRow key={`f${f.index}`} f={f} choice={choice} off={off} onOpen={() => setOpen(`f${f.index}`)} />,
      };
    }),
  ];
  const only = entries.length === 1 ? entries[0] : undefined;
  const shown = only ?? entries.find((e) => e.id === open);
  const plan = planOf(held, choices, who);
  const count = plan.items.length + plan.files.length;
  const close = (label: string) => (
    <Btn variant="secondary" minWidth={132} tail="close" onClick={p.onCancel}>
      {label}
    </Btn>
  );
  const actions = only === undefined && shown ? (
    <Btn variant="primary" minWidth={132} onClick={() => setOpen(null)}>
      {t('importer.back')}
    </Btn>
  ) : only?.bad || only?.baseless ? (
    <>
      {close(t('common:actions.close'))}
      <Btn variant="primary" minWidth={132} tail="chev" onClick={p.onPick}>
        {t(only.bad ? 'importer.other' : 'importer.package')}
      </Btn>
    </>
  ) : (
    <>
      {close(t('common:actions.cancel'))}
      <Btn variant="primary" minWidth={132} disabled={count === 0 || p.reading} disabledReason={p.reading ? t('importer.reading') : (only?.off ?? t('packages.nothing'))} onClick={() => p.onStart(plan)}>
        {only === undefined ? t('packages.install', { count }) : p.rebuild !== null ? t('importer.rebuild') : t('common:actions.import')}
      </Btn>
    </>
  );
  const title = shown ? t(p.rebuild !== null ? 'importer.rebuildTitle' : 'importer.title', { name: shown.name }) : t('importer.titleMany', { count: entries.length });
  return (
    <Pop open title={title} width={540} keepOnScrim onClose={p.onCancel} actions={actions}>
      <div className={styles.body} data-import="" aria-busy={p.reading || undefined}>
        {p.failure && <Reason failure={p.failure} />}
        {shown ? shown.view : (
          <ul className={styles.list} aria-label={t('importer.list')}>
            {entries.map((e) => e.row)}
          </ul>
        )}
      </div>
    </Pop>
  );
}

/** One package of several: its head and name open the details, then its versions and 覆盖. */
function PackageRow({ c, on = false, onReplace, onOpen }: { c: PackageCandidate; on?: boolean; onReplace?: (on: boolean) => void; onOpen?: () => void }) {
  const { t } = useTranslation('character');
  if ('error' in c)
    return (
      <li className={styles.row} data-package={c.index} data-relation="error">
        <RowName name={c.file} />
        <Reason failure={parseFailure(c.error)} />
      </li>
    );
  const why = replaceable(c) ? replaceNote(c, on) : c.relation === 'same' ? t('importer.same') : '';
  return (
    <li className={styles.row} data-package={c.index} data-relation={c.relation} data-on={packageOff(c, on) === null || undefined}>
      <RowName name={c.name} art={c.about?.head ?? undefined} sub={c.relation === 'new' ? `${t('packages.new')} · ${c.incomingVersion}` : versions(c)} onOpen={onOpen} />
      {why && <p className={styles.note}>{why}</p>}
      {replaceable(c) && <ReplaceRow c={c} on={on} size="sm" onChange={(v) => onReplace?.(v)} />}
    </li>
  );
}

function FileRow({ f, choice, off, onOpen }: { f: HeldFile; choice: FileChoice; off: string | null; onOpen: () => void }) {
  const { t } = useTranslation('character');
  const model = choice.as === 'model';
  const bad = choice.as === null || (model && f.error !== null);
  const kind = choice.as === null ? undefined : t(`importer.kind.${choice.as}`);
  return (
    <li className={styles.row} data-file={f.index} data-relation={bad ? 'error' : undefined} data-on={off === null || undefined}>
      <RowName name={model && !bad ? choice.name : f.file} art={model ? (f.model?.info.thumbnail ?? undefined) : undefined} sub={model && f.model ? `${kind} · ${formatText(f.model.format)}` : kind} onOpen={onOpen} />
      {bad ? <Reason failure={f.error!} /> : off && <p className={styles.note}>{off}</p>}
    </li>
  );
}

function RowName({ name, art, sub, onOpen }: { name: string; art?: string | undefined; sub?: string | undefined; onOpen?: (() => void) | undefined }) {
  const face = (
    <>
      <CharacterArt src={art} name={name} kind="head" w={40} h={40} />
      <span className={styles.names}>
        <b>{name}</b>
        {sub && <small>{sub}</small>}
      </span>
    </>
  );
  return onOpen ? (
    <button type="button" className={styles.rowWho} aria-label={name} onClick={onOpen}>
      {face}
      <i className={styles.chev} aria-hidden="true" />
    </button>
  ) : <span className={styles.rowWho}>{face}</span>;
}

/** The running import: how far it is; 取消导入 while a model converts. Closing the window leaves it running. */
export function RunningWindow({ name, rebuild, onHide }: { name: string; rebuild: boolean; onHide: () => void }) {
  const { t } = useTranslation('character');
  const state = useImportState();
  const { task, stopping } = useConversion();
  return (
    <Pop
      open
      title={t(rebuild ? 'importer.rebuilding' : 'importer.running', { name })}
      width={540}
      keepOnScrim
      onClose={onHide}
      actions={
        task !== null && (
          <Btn variant="secondary" minWidth={132} tail="close" loading={stopping} disabled={installing(state)} disabledReason={t('importer.installing')} onClick={cancelConversion}>
            {t('importer.cancel')}
          </Btn>
        )
      }
    >
      <div className={styles.run} role="status">
        <p>
          <span>{importStageLabel(state.stage)}</span>
          <b>{importPct(state)}%</b>
        </p>
        <LoadBar fraction={state.fraction} name={importStageLabel(state.stage)} tone="light" bare />
      </div>
    </Pop>
  );
}

/** The files are being told apart. */
export function ReadingWindow({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('character');
  return (
    <Pop open title={t('importer.reading')} keepOnScrim onClose={onClose}>
      <LoadBar fraction={0} indeterminate bare tone="light" />
    </Pop>
  );
}

/** A character an import made or rebuilt. */
export interface Made {
  id: string;
  name: string;
  art?: string | undefined;
  gender?: 'female' | 'male' | undefined;
  rebuilt: boolean;
  /** What the rebuilt one could not take over. */
  lost: string[];
  /** How many of her motion chain edits the rebuilt one could not take over. */
  chains: number;
  /** The parts of the model the conversion did without that the confirm did not name. */
  leftOut: string[];
}

export const madeText = (m: Made) => i18next.t(m.rebuilt ? 'character:importer.rebuilt' : 'character:importer.done', { name: m.name });
export const switchText = (m: Made) => (m.gender ? i18next.t('character:importer.switchTo', { ta: pronounOf(m.gender) }) : i18next.t('character:importer.switchToUnknown'));

/** The import's result: the character, and the key that switches to her, or that shows her where she is the current one;
 *  `onEngine` while no model answers her: the next step, and the key to the AI engine. */
export function MadeWindow({ made, onSwitch, onShow, onEngine, onClose }: { made: Made; onSwitch: (() => void) | null; onShow: (() => void) | null; onEngine: (() => void) | null; onClose: () => void }) {
  const { t } = useTranslation(['character', 'common']);
  return (
    <Pop
      open
      title={madeText(made)}
      onClose={onClose}
      actions={
        <>
          <Btn variant="secondary" minWidth={132} tail="close" onClick={onClose}>
            {t('common:actions.close')}
          </Btn>
          {onSwitch && (
            <Btn variant="primary" minWidth={132} onClick={onSwitch}>
              {switchText(made)}
            </Btn>
          )}
          {onShow && (
            <Btn variant="primary" minWidth={132} onClick={onShow}>
              {t('name.show')}
            </Btn>
          )}
        </>
      }
    >
      <div className={styles.body}>
        <div className={styles.made}>
          <CharacterArt src={made.art} name={made.name} kind="head" w={132} h={132} />
          {onShow && <p>{t('importer.onDesk', { ta: pronounOf(made.gender) })}</p>}
          {/* The foot fits two keys: this one sits under its line. */}
          {onEngine && <p>{t('importer.noEngine', { ta: pronounOf(made.gender) })}</p>}
          {onEngine && (
            <Btn variant="link" go onClick={onEngine}>
              {t('importer.openEngine')}
            </Btn>
          )}
          {made.lost.map((name, i) => <p key={i} className={styles.note}>{t('importer.lost', { name })}</p>)}
          {made.chains > 0 && <p className={styles.note}>{t('importer.chains', { count: made.chains })}</p>}
        </div>
        <LeftOut codes={made.leftOut} />
      </div>
    </Pop>
  );
}
