import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { HeldFile, HeldKind, HeldModel, ImportInspection, PackageCandidate, PackageRelation } from '../../bridge/character';
import { parseFailure } from '../../domain/errorText';
import { minSec } from '../../domain/time';
import { cancelConversion, installing, useConversion } from '../../features/character/conversion';
import { importPct, importStageLabel, useImportState } from '../../features/character/useImportState';
import i18next, { pronounOf } from '../../i18n';
import { getBridge } from '../../bridge';
import { getPlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, CharacterArt, Field, focusNext, Fold, InfoTip, KV, Pill, Select, Switch } from '../../ui';
import { GameSeg, LoadBar, PanelHead, Pop } from '../../ui/game';
import { baseReason, formatText, importReason, leftOutGroups, licenseText, originText, type ImportFailure } from './importText';
import { sizeText } from '../../domain/components';
import { voiceLanguage } from './labels';
import { chips, PROFILE_KEYS } from './profileLabels';
import { letters, NAME_MAX, nameOk } from '../../../../protocol/ui-bridge/motion.mts';
import rows from '../mmd/ImportDialog.module.css';
import styles from './PackageImport.module.css';

export type Held = Pick<Extract<ImportInspection, { ok: true }>, 'task' | 'files' | 'packages'>;
export type Readable = Exclude<PackageCandidate, { error: string }>;

/** What the user set for one file: `as` the kind it is imported as; for a model its name, whether it is a look
 *  of the character `base` or a new one with her motions and light (with the app's own when it is empty), what else of hers that one starts with, whether it takes her materials, whether it swings by its file's own physics, whether her clothes can be pulled off, and whether they said they may use one whose author forbids changes; for a motion its music and, of a file with several, the ticked ones. */
export interface FileChoice { as: HeldKind | null; name: string; look: boolean; base: string; persona: boolean; voice: boolean; materials: boolean; physics: boolean; garments: boolean; mine: boolean; bgm: string | null; takes: number[] }
export interface Choices { replace: Record<number, boolean>; files: Record<number, FileChoice> }

export interface ImportPlan {
  items: { index: number; replace: boolean }[];
  files: { file: HeldFile; choice: FileChoice }[];
}

const stem = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/(.)\.[^.]*$/, '$1');

/** Whether a package has the 覆盖 switch: one whose id is installed, unless it is the same package, which the install skips. */
const replaceable = (c: Readable) => c.relation !== 'new' && c.relation !== 'same';

export const firstChoice = (f: HeldFile, look = false): FileChoice => ({
  // A song came with it: it is meant as a motion. A dance's own stage is a model that cannot be a character.
  as: f.bgm !== undefined ? 'motion' : f.error && f.also.includes('dance') ? 'dance' : f.kind,
  name: f.model ? letters(f.model.info.name?.trim() || stem(f.model.member)).slice(0, NAME_MAX).join('') : '',
  look: look && Boolean(f.model?.base),
  base: f.model?.base ?? '',
  persona: false,
  voice: false,
  materials: false,
  physics: f.model?.physics ?? true,
  garments: f.model?.garments ?? false,
  mine: false,
  bgm: f.bgm ?? null,
  takes: f.takes?.map((x) => x.index) ?? [],
});

export const withChoice = (choices: Choices, index: number, c: Partial<FileChoice>): Choices =>
  ({ ...choices, files: { ...choices.files, [index]: { ...choices.files[index]!, ...c } } });

/** 覆盖 at first: on for a newer package only, and never over a character made from the user's own model, a damaged package or when an outfit stays behind. */
const updates = (c: Readable) => c.relation === 'newer' && !c.ownModel && !c.damaged && c.outfitsLeft.length === 0;

export const firstChoices = ({ files, packages }: Held, look: boolean): Choices => ({
  replace: Object.fromEntries(packages.flatMap((c) => 'error' in c || !replaceable(c) ? [] : [[c.index, updates(c)]])),
  files: Object.fromEntries(files.map((f) => [f.index, firstChoice(f, look)])),
});

const relationNote = (r: PackageRelation) =>
  r === 'older' || r === 'same_version_different_content' ? i18next.t(`character:packages.relation.${r}`) : null;
const note = (c: Readable) =>
  [relationNote(c.relation), c.damaged ? i18next.t('character:packages.damaged') : null].filter(Boolean).join(i18next.t('character:packages.noteJoin')) || null;

/** What replacing the installed package keeps of the user's imports; null when they imported nothing into it. */
const importsNote = ({ outfits, motions }: { outfits: number; motions: number }) => {
  const parts = [
    outfits > 0 ? i18next.t('character:packages.kept.outfits', { count: outfits }) : null,
    motions > 0 ? i18next.t('character:packages.kept.motions', { count: motions }) : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? i18next.t('character:packages.kept.text', { parts: parts.join(i18next.t('character:packages.kept.join')) }) : null;
};

/** `held` and `choices` once the mod folder of the outfit `id` of the package `index` is kept. */
export const withFolder = (held: Held, choices: Choices, index: number, id: string): { held: Held; choices: Choices } => {
  const packages = held.packages.map((c) => ('error' in c || c.index !== index ? c : { ...c, outfitsLeft: c.outfitsLeft.filter((o) => o.id !== id) }));
  const now = packages.find((c) => c.index === index);
  return { held: { ...held, packages }, choices: now && !('error' in now) && updates(now) ? { ...choices, replace: { ...choices.replace, [index]: true } } : choices };
};

/** Why a package is not imported as things stand; null when it is. */
const packageOff = (c: PackageCandidate, replace: boolean): string | null =>
  'error' in c ? i18next.t('character:packages.nothing') : c.relation === 'same' ? i18next.t('character:importer.same')
    : replaceable(c) && !replace ? (note(c) ?? i18next.t('character:packages.nothing')) : null;

export const inGuide = () => getBridge().surface === 'onboarding';

/** Why a file is not imported as things stand; null when it is. `who`: the current character's name. */
function fileOff(f: HeldFile, c: FileChoice, who: string | null): string | null {
  if (c.as === null) return importReason(f.error ?? { code: 'unsupported_model:unreadable' }).text;
  if (c.as !== 'model' && inGuide()) return i18next.t('character:importer.later');
  if (c.as === 'dance') return getPlugins().dance ? null : offReason('dance');
  if (c.as === 'motion' && f.takes && c.takes.length === 0) return i18next.t('character:importer.noTake');
  if (c.as !== 'model') return who === null ? i18next.t('character:importer.noCharacter') : null;
  if (f.error) return importReason(f.error).text;
  if (!nameOk(c.name)) return i18next.t('features:character.motionImport.bad_title');
  return f.model?.info.mayChange === false && !c.mine ? i18next.t('features:character.modelImport.not_permitted') : null;
}

const NONE = '—';
const shown = (text: string | null | undefined) => text || NONE;
const versions = (c: Readable) =>
  c.installedVersion === null ? c.incomingVersion : i18next.t('character:packages.version', { from: c.installedVersion, to: c.incomingVersion });

export const genderOf = (c: Readable) => {
  const value = c.about?.profile.find((f) => f.label === '性别')?.value;
  return value === '女' ? 'female' as const : value === '男' ? 'male' as const : undefined;
};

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
  const action = t('packages.replace');
  return (
    <span className={styles.act}>
      <span aria-hidden="true">{action}</span>
      <Switch size={size} checked={on} label={t('packages.switch', { action, name: c.name })} onChange={onChange} />
    </span>
  );
}

const replaceNote = (c: Readable, on: boolean) =>
  [note(c), c.ownModel ? i18next.t('character:packages.own') : null, on ? importsNote({ ...c.installedImports, outfits: c.installedImports.outfits - c.outfitsLeft.length }) : null].filter(Boolean).join(i18next.t('character:packages.noteJoin'));

function PackageView({ c, on, reading, onReplace, onFolder }: { c: Readable; on: boolean; reading: boolean; onReplace: (on: boolean) => void; onFolder: (outfit: string) => void }) {
  const { t } = useTranslation(['character', 'common']);
  const a = c.about;
  const field = (label: string) => a?.profile.find((f) => f.label === label)?.value ?? '';
  const cells = chips(c.name, a?.profile ?? []);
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
      <div className={styles.cols}>
        <div>
          {c.outfitsLeft.map((o) => (
            <div key={o.id} className={styles.ask} data-tone="warn">
              <p>{t('packages.left', { name: o.name })}</p>
              <Btn size="sm" disabled={reading} disabledReason={t('importer.reading')} onClick={() => onFolder(o.id)}>
                {t('look.chooseFolder')}
              </Btn>
            </div>
          ))}
          {(why || replaceable(c)) && (
            <div className={styles.ask}>
              <p>{why}</p>
              {replaceable(c) && <ReplaceRow c={c} on={on} onChange={onReplace} />}
            </div>
          )}
          {cells.length > 0 && <KV look="cells" items={cells.map(({ label, value }) => ({ key: t(`profile.${PROFILE_KEYS[label]}`), value }))} />}
          <KV
            items={[
              { key: t('name.version'), value: shown(versions(c)) },
              ...(a
                ? [
                    { key: t('importer.fields.size'), value: sizeText(a.bytes) },
                    { key: t('importer.fields.looks'), value: shown(a.appearances.map((x) => x.name ?? x.id).join(t('packages.kept.join'))) },
                    { key: t('importer.fields.motions'), value: t('importer.motions', { count: a.motions }) },
                    { key: t('importer.fields.expressions'), value: t('importer.expressions', { count: a.expressions }) },
                    { key: t('importer.fields.voice'), value: shown(a.voiceLanguages.map(voiceLanguage).join(t('packages.kept.join'))) },
                    ...(a.origin ? [{ key: t('importer.fields.origin'), value: shown(originText(a.origin)) }] : []),
                  ]
                : []),
            ]}
          />
        </div>
        {a && (
          <section className={styles.sec}>
            <PanelHead title={t('importer.fields.who', { ta: pronounOf(genderOf(c)) })} />
            <p className={styles.persona}>{a.persona || NONE}</p>
          </section>
        )}
      </div>
    </div>
  );
}

interface FileViewProps {
  file: HeldFile;
  choice: FileChoice;
  onChoice: (c: Partial<FileChoice>) => void;
  onMember: (member: string) => void;
  onMusic: () => void;
  reading: boolean;
  who: string | null;
  rebuild: string | null;
}

/** Names the installed characters apart: two of one name get their ids. */
const baseOptions = (bases: NonNullable<HeldModel['bases']>) =>
  bases.map((b) => ({
    value: b.id,
    label: bases.some((o) => o !== b && o.name === b.name) ? `${b.name} (${b.id})` : b.name,
    ...(b.usable ? {} : { off: baseReason(b.reason, b.lacks) }),
  }));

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

const memberOptions = (members: readonly string[]) => {
  const names = members.map((m) => m.slice(m.lastIndexOf('/') + 1)), seen = new Set<string>(), twice = new Set<string>();
  for (const name of names) (seen.has(name) ? twice : seen).add(name);
  return members.map((m, i) => ({ value: m, label: twice.has(names[i]!) ? m : names[i]! }));
};

/** What a file is imported as; a model as a new character or as a look of one that can wear it. */
function AsRow({ file, choice, onChoice }: Pick<FileViewProps, 'file' | 'choice' | 'onChoice'>) {
  const { t } = useTranslation('character');
  const wearer = file.model?.bases?.find((b) => b.usable && b.id === choice.base) ?? file.model?.bases?.find((b) => b.usable);
  const options = [file.kind, ...file.also].flatMap((k): { value: string; label: string }[] => (k === null ? []
    : k !== 'model' ? [{ value: k, label: t(`importer.kind.${k}`) }] : [{ value: 'new', label: t('importer.asNew') }, ...(inGuide() || !wearer ? [] : [{ value: 'look', label: t('importer.asLook') }])]));
  return options.length === 1 ? null : (
    <div className={styles.pick}>
      <span aria-hidden="true">{t('importer.fields.as')}</span>
      <GameSeg label={t('importer.fields.as')} width={Math.max(240, options.length * 110)} value={choice.as !== 'model' ? (choice.as ?? '') : choice.look ? 'look' : 'new'} options={options}
        onChange={(to) => onChoice(to === 'look' ? { as: 'model', look: true, base: wearer!.id } : to === 'new' ? { as: 'model', look: false } : { as: to as HeldKind })} />
    </div>
  );
}

function ModelView({ file, model, choice, onChoice, onMember, reading, rebuild }: FileViewProps & { model: HeldModel }) {
  const { t } = useTranslation(['character', 'features']);
  const { info, body } = model;
  const read = file.error === null;
  const missing = [...new Set(model.missingTextures)];
  const base = model.bases?.find((b) => b.id === choice.base);
  const asked = rebuild === null && !inGuide();
  // What the file does not say is left out.
  const fields = [
    { key: t('importer.fields.author'), value: info.author },
    { key: t('name.version'), value: info.version },
    { key: t('importer.fields.license'), value: licenseText(info) },
    ...(read
      ? [
          { key: t('importer.fields.expressions'), value: t('importer.expressions', { count: body.expressions }) },
          { key: t('importer.fields.swings'), value: t(body.swings ? 'importer.swings' : 'importer.still') },
        ]
      : []),
    { key: t('importer.fields.size'), value: sizeText(model.bytes) },
  ].flatMap(({ key, value }) => (value ? [{ key, value }] : []));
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
        tags={<Pill tone="neutral">{formatText(model.format)}</Pill>}
      />
      <dl className={styles.facts}>
        {fields.map(({ key, value }) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {file.error && <Reason failure={file.error} />}
      <div className={styles.form}>
        {model.members.length > 1 && (
          <div className={styles.pick}>
            <span aria-hidden="true">{t('importer.fields.member')}</span>
            <Select label={t('importer.fields.member')} value={model.member} disabled={reading} options={memberOptions(model.members)} onChange={onMember} />
          </div>
        )}
        {read && asked && file.also.length === 0 && <AsRow {...{ file, choice, onChoice }} />}
        {read && !(rebuild !== null && choice.look) && model.bases?.length ? (
          <div className={styles.pick}>
            <span aria-hidden="true" data-alt={t(choice.look ? 'importer.fields.base' : 'importer.fields.wearer')}>{t(choice.look ? 'importer.fields.wearer' : 'importer.fields.base')}</span>
            <Select label={t(choice.look ? 'importer.fields.wearer' : 'importer.fields.base')} value={choice.base} disabled={reading} options={[...(choice.look ? [] : [{ value: '', label: t('importer.fields.ownBase') }]), ...baseOptions(model.bases)]} onChange={(id) => {
              const to = model.bases!.find((b) => b.id === id);
              onChoice({ base: id, persona: choice.persona && to !== undefined, voice: choice.voice && to?.voice === true, materials: choice.materials && to?.materials === true });
            }} />
          </div>
        ) : null}
        {read && asked && base?.usable && (choice.look ? ['materials'] as const : ['materials', 'persona', 'voice'] as const).map((part) => {
          const label = t(`importer.copy.${part}`, { name: base.name }), none = part !== 'persona' && !base[part];
          return (
            <div key={part} className={styles.pick}>
              <span aria-hidden="true">{label}</span>
              <Switch checked={choice[part] && !none} label={label} disabled={none} disabledReason={t(part === 'materials' ? 'importer.copy.noMaterials' : 'importer.copy.noVoice', { name: base.name })} onChange={(on) => onChoice({ [part]: on })} />
            </div>
          );
        })}
        {read && model.format === 'pmx' && (
          <div className={styles.pick}>
            <span aria-hidden="true">{t('importer.physics')}</span>
            <Switch checked={choice.physics && body.physics} label={t('importer.physics')} disabled={!body.physics} disabledReason={t('importer.noPhysics')} onChange={(physics) => onChoice({ physics })} />
          </div>
        )}
        {read && (
          <div className={styles.pick}>
            <span className={styles.said}>
              <span aria-hidden="true">{t('features:character.modelImport.garments.title')}</span>
              <InfoTip>{t('features:character.modelImport.garments.info')}</InfoTip>
            </span>
            <Switch checked={choice.garments && body.garments} label={t('features:character.modelImport.garments.title')} disabled={!body.garments} disabledReason={t('features:character.modelImport.garments.none')} onChange={(garments) => onChoice({ garments })} />
          </div>
        )}
      </div>
      {read && info.mayChange === false && (
        <div className={styles.ask} data-tone="warn">
          <p>{t('features:character.modelImport.not_permitted')}</p>
          <span className={styles.act}>
            <span aria-hidden="true">{t('importer.mine')}</span>
            <Switch checked={choice.mine} label={t('importer.mine')} onChange={(mine) => onChoice({ mine })} />
          </span>
        </div>
      )}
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
  const { t } = useTranslation(['character', 'common']);
  const { file, choice, onChoice } = p;
  const off = choice.as === 'dance' || inGuide() ? fileOff(file, choice, p.who) : null;
  return (
    <div className={styles.view} data-file={file.index} data-kind={choice.as ?? 'none'}>
      {file.also.length > 0 && <AsRow {...p} />}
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
            {choice.as !== 'dance' && !inGuide() && (
              <KV
                items={[
                  { key: t('importer.fields.to'), value: shown(p.who) },
                  ...(choice.as !== 'motion' ? [] : [{
                    key: t('motionTable.media.bgm'), value: choice.bgm ?? undefined,
                    end: choice.bgm === null ? <Btn size="sm" onClick={p.onMusic}>{t('importer.chooseMusic')}</Btn>
                      : <Btn size="sm" onClick={() => onChoice({ bgm: null })}>{t('common:actions.remove')}</Btn>,
                  }]),
                ]}
              />
            )}
            {choice.as === 'motion' && !inGuide() && file.takes && (
              <fieldset className={rows.group}>
                <legend className={rows.head}>{t('importer.fields.motions')}</legend>
                <ul className={rows.bodies}>
                  {file.takes.map(({ index, name, durationS }) => (
                    <li key={index} className={rows.body}>
                      <label className={rows.pick}>
                        <input type="checkbox" className={rows.box} checked={choice.takes.includes(index)}
                          onChange={(e) => onChoice({ takes: e.target.checked ? [...choice.takes, index] : choice.takes.filter((i) => i !== index) })} />
                        <span className={rows.label}>{name}</span>
                        <span className={rows.dur}>{minSec(Math.round(durationS))}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
          </>
        )}
    </div>
  );
}

export interface ImportWindowProps {
  held: Held;
  choices: Choices;
  onChoices: (c: Choices) => void;
  failure: ImportFailure | null;
  reading: boolean;
  who: string | null;
  rebuild: string | null;
  onMember: (index: number, member: string) => void;
  /** Asks for the motion's music. */
  onMusic: (index: number) => void;
  /** Asks for the mod folder of the installed character's outfit. */
  onFolder: (c: Readable, outfit: string) => void;
  onStart: (plan: ImportPlan) => void;
  onCancel: () => void;
  onPick: () => void;
}

export function ImportWindow(p: ImportWindowProps) {
  const { t } = useTranslation(['character', 'common', 'features']);
  const { held, choices, onChoices, who } = p;
  const [open, setOpen] = useState<string | null>(null);
  const replaceOf = (c: PackageCandidate) => choices.replace[c.index] === true;
  const setFile = (f: HeldFile, c: Partial<FileChoice>) => onChoices(withChoice(choices, f.index, c));
  const plan: ImportPlan = { items: [], files: [] };
  const entries = [
    ...held.packages.map((c) => {
      const id = `p${c.index}`, on = replaceOf(c), base = { id, off: packageOff(c, on) };
      if ('error' in c) {
        const reason = <Reason failure={parseFailure(c.error)} />;
        return {
          ...base, name: c.file, bad: true,
          view: (
            <div className={styles.view} data-package={c.index} data-relation="error">
              <b className={styles.big}>{c.file}</b>
              {reason}
            </div>
          ),
          row: (
            <li key={id} className={styles.row} data-package={c.index} data-relation="error">
              <RowName name={c.file} />
              {reason}
            </li>
          ),
        };
      }
      if (base.off === null) plan.items.push({ index: c.index, replace: replaceable(c) });
      const face = { c, on, onReplace: (to: boolean) => onChoices({ ...choices, replace: { ...choices.replace, [c.index]: to } }) };
      return { ...base, name: c.name, bad: false, view: <PackageView {...face} reading={p.reading} onFolder={(outfit) => p.onFolder(c, outfit)} />, row: <PackageRow key={id} {...face} onOpen={() => setOpen(id)} /> };
    }),
    ...held.files.map((f) => {
      const choice = choices.files[f.index]!;
      const off = fileOff(f, choice, who);
      if (off === null) plan.files.push({ file: f, choice });
      return {
        id: `f${f.index}`, name: p.rebuild ?? (choice.as === 'model' ? choice.name : f.file), off, bad: choice.as === null || (choice.as === 'model' && f.error !== null),
        view: <FileView file={f} choice={choice} onChoice={(c) => setFile(f, c)} onMember={(m) => p.onMember(f.index, m)} onMusic={() => p.onMusic(f.index)} reading={p.reading} who={who} rebuild={p.rebuild} />,
        row: <FileRow key={`f${f.index}`} f={f} choice={choice} off={off} onOpen={() => setOpen(`f${f.index}`)} />,
      };
    }),
  ];
  const only = entries.length === 1 ? entries[0] : undefined;
  const shown = only ?? entries.find((e) => e.id === open);
  const count = plan.items.length + plan.files.length;
  // One motion, dance or outfit, or a file that cannot be read, has a line or two to show.
  const short = only !== undefined && (only.bad || held.files.some((f) => choices.files[f.index]!.as !== 'model'));
  const width = short ? 540 : only && held.files.length === 1 ? 680 : 'wide';
  const close = (label: string) => (
    <Btn variant="secondary" minWidth={132} tail="close" onClick={p.onCancel}>
      {label}
    </Btn>
  );
  const actions = only === undefined && shown ? (
    <Btn variant="primary" minWidth={132} onClick={() => (setOpen(null), focusNext(`[data-import] [data-${shown.id[0] === 'p' ? 'package' : 'file'}="${shown.id.slice(1)}"] button`))}>
      {t('importer.back')}
    </Btn>
  ) : only?.bad ? (
    <>
      {close(t('common:actions.close'))}
      <Btn variant="primary" minWidth={132} tail="chev" onClick={p.onPick}>
        {t('importer.other')}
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
    <Pop open title={title} width={width} keepOnScrim onClose={p.onCancel} actions={actions}>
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

function PackageRow({ c, on, onReplace, onOpen }: { c: Readable; on: boolean; onReplace: (on: boolean) => void; onOpen: () => void }) {
  const { t } = useTranslation('character');
  const why = replaceable(c) ? replaceNote(c, on) : c.relation === 'same' ? t('importer.same') : '';
  return (
    <li className={styles.row} data-package={c.index} data-relation={c.relation} data-on={packageOff(c, on) === null || undefined}>
      <RowName name={c.name} art={c.about?.head ?? undefined} sub={c.relation === 'new' ? `${t('packages.new')} · ${c.incomingVersion}` : versions(c)} onOpen={onOpen} />
      {why && <p className={styles.note}>{why}</p>}
      {c.outfitsLeft.map((o) => <p key={o.id} className={styles.note}>{t('packages.left', { name: o.name })}</p>)}
      {replaceable(c) && <ReplaceRow c={c} on={on} size="sm" onChange={onReplace} />}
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

/** `nth`: which of how many. */
export function RunningWindow({ name, rebuild, nth, onHide }: { name: string; rebuild: boolean; nth?: readonly [number, number] | undefined; onHide: () => void }) {
  const { t } = useTranslation('character');
  const state = useImportState();
  const { task, stopping } = useConversion();
  return (
    <Pop
      open
      title={nth ? t('importer.rebuildingMany', { name, at: nth[0], of: nth[1] }) : t(rebuild ? 'importer.rebuilding' : 'importer.running', { name })}
      width={540}
      keepOnScrim
      onClose={onHide}
      actions={
        task !== null && (
          <Btn variant="secondary" minWidth={132} tail="close" loading={stopping} disabled={installing(state)} disabledReason={t('importer.installing')} onClick={cancelConversion}>
            {t(rebuild ? 'importer.cancelRebuild' : 'importer.cancel')}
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

export function ReadingWindow({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('character');
  return (
    <Pop open title={t('importer.reading')} keepOnScrim onClose={onClose}>
      <LoadBar fraction={0} indeterminate bare tone="light" />
    </Pop>
  );
}

export interface Made {
  id: string;
  name: string;
  art?: string | undefined;
  gender?: 'female' | 'male' | undefined;
  rebuilt: boolean;
  lost: string[];
  gone: string[];
  leftOut: string[];
}

export const madeText = (m: Made) => i18next.t(m.rebuilt ? 'character:importer.rebuilt' : 'character:importer.done', { name: m.name });
export const switchText = (m: Made) => (m.gender ? i18next.t('character:importer.switchTo', { ta: pronounOf(m.gender) }) : i18next.t('character:importer.switchToUnknown'));

export function MadeWindow({ made, onDesk, onSwitch, onShow, onEngine, onClose }: { made: Made; onDesk: boolean; onSwitch: (() => void) | null; onShow: (() => void) | null; onEngine: (() => void) | null; onClose: () => void }) {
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
          {onDesk && <p>{t('importer.onDesk', { ta: pronounOf(made.gender) })}</p>}
          {onEngine && <p>{t('importer.noEngine', { ta: pronounOf(made.gender) })}</p>}
          {onEngine && (
            <Btn variant="link" go onClick={onEngine}>
              {t('importer.openEngine')}
            </Btn>
          )}
          {made.lost.map((name, i) => <p key={i} className={styles.note}>{t('importer.lost', { name })}</p>)}
          {made.gone.map((name, i) => <p key={i} className={styles.note}>{t('importer.gone', { name })}</p>)}
        </div>
        <LeftOut codes={made.leftOut} />
      </div>
    </Pop>
  );
}
