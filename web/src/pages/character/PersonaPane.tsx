// 角色 › 设定：她的六项人设，读角色包原文，改了离开即存为她的绑定覆盖（PUT /characters/:id/binding 整份替换）。
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put, seg } from '../../bridge/agentd';
import type { Toast } from '../../shell/feedback';
import { ErrBar, Icon, IconBtn, Skel } from '../../ui';
import { Barcode, MicroLabel } from '../../ui/game';
import { failure } from './api';
import { Panel } from './Panel';
import styles from './PersonaPane.module.css';

interface Catchphrase {
  phrase: string;
  when: string;
}

/** The card fields agentd lets a character's binding override (binding_routes.py), in the order the pane draws them. */
interface Persona {
  user_title: string;
  identity: string;
  personality: string;
  relationship: string;
  tone_rules: string[];
  catchphrases: Catchphrase[];
}
type Key = keyof Persona;
const TEXT_KEYS = ['user_title', 'identity', 'personality', 'relationship', 'tone_rules'] as const;
type TextKey = (typeof TEXT_KEYS)[number];

/** The small Latin line under each row's label; decoration only. */
const MICRO: Record<TextKey, string> = {
  user_title: 'CALL / NAME',
  identity: 'IDENTITY',
  personality: 'TRAIT',
  relationship: 'RELATION',
  tone_rules: 'SPEECH',
};

/** GET and PUT /characters/:id/binding's persona: the user's overrides and her package's text in the reply language. */
interface WirePersona {
  overrides: Partial<Persona>;
  defaults: Persona;
}

type PersonaTab = 'base' | 'phrases';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function PersonaPane({ character, toast }: { character: string; toast: Toast }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const key = ['character', 'persona', character];
  const q = useQuery({ queryKey: key, queryFn: () => get<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`).then((b) => b.persona), enabled: character !== '' });
  const [tab, setTab] = useState<PersonaTab>('base');
  const [open, setOpen] = useState<TextKey | null>(null);

  /** Saves `overrides` whole; none left clears the persona override. */
  const save = (overrides: Partial<Persona>) =>
    put<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }).then(
      (b) => qc.setQueryData(key, b.persona),
      (e: unknown) => toast(t('persona.saveFailed', { reason: failure(e).text })),
    );

  const tabs = [
    { id: 'base', label: t('persona.title'), icon: 'user' as const },
    { id: 'phrases', label: t('persona.fields.catchphrases'), icon: 'g-quote' as const },
  ];
  const panel = (body: ReactNode) => (
    <Panel tabs={tabs} value={tab} onTab={(id) => setTab(id as PersonaTab)} pane="persona">
      {body}
    </Panel>
  );
  if (q.isError) return panel(<ErrBar message={t('persona.readFailed', { reason: failure(q.error).text })} />);
  const p = q.data;
  if (!p) return panel(<Skel rows={6} />);
  /** `value` for `k`: an override equal to her package's text is dropped. */
  const set = (k: Key, value: Persona[Key]) => {
    const { [k]: _old, ...rest } = p.overrides;
    if (same(value, (p.overrides[k] ?? p.defaults[k]))) return;
    void save(same(value, p.defaults[k]) ? rest : { ...rest, [k]: value });
  };
  const reset = (k: Key) => {
    const { [k]: _gone, ...rest } = p.overrides;
    void save(rest);
  };
  const changed = (k: Key) => Object.hasOwn(p.overrides, k);
  const resetKey = (k: Key) =>
    changed(k) && <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: t(`persona.fields.${k}`) })} onClick={() => reset(k)} />;

  return panel(
    <div className={styles.sheet} data-theme="dark" key={JSON.stringify(p.overrides)}>
      <div className={styles.head} data-archive-head="" aria-hidden="true">
        <Icon name="folder" size={14} />
        <MicroLabel>{`PERSONA_${character}`}</MicroLabel>
        <span className={styles.sp} />
        <Barcode width={96} height={12} />
      </div>
      {tab === 'base' ? (
        <div className={styles.rows}>
          {TEXT_KEYS.map((k) => {
            const title = t(`persona.fields.${k}`);
            const rules = k === 'tone_rules';
            const value = rules ? (p.overrides.tone_rules ?? p.defaults.tone_rules).join('\n') : (p.overrides[k] ?? p.defaults[k]);
            const on = open === k;
            return (
              <div key={k} className={styles.row} data-row={`persona.${k}`} data-open={on || undefined} data-modified={changed(k) || undefined}>
                <div className={styles.line}>
                  <span className={styles.label}>
                    <span className={styles.title}>{title}</span>
                    <MicroLabel>{MICRO[k]}</MicroLabel>
                  </span>
                  {k === 'user_title' ? (
                    <span className={styles.pill} data-value="pill" title={value}>
                      {value}
                    </span>
                  ) : (
                    <span className={styles.value} data-value="line" title={value}>
                      {value.replace(/\n/g, ' ')}
                    </span>
                  )}
                  {resetKey(k)}
                  <i className={styles.rule} aria-hidden="true" />
                  <IconBtn icon="more" size="sm" label={t('persona.edit', { label: title })} expanded={on} onClick={() => setOpen(on ? null : k)} />
                </div>
                {on && (
                  <div className={styles.edit}>
                    <TextEdit
                      label={title}
                      value={value}
                      single={k === 'user_title'}
                      onSave={(v) => (rules ? set('tone_rules', v.split('\n').map((l) => l.trim()).filter(Boolean)) : set(k, v))}
                    />
                    <i className={styles.arcs} aria-hidden="true" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <Catchphrases items={p.overrides.catchphrases ?? p.defaults.catchphrases} reset={resetKey('catchphrases')} onSave={(v) => set('catchphrases', v)} />
      )}
    </div>,
  );
}

/** A text kept as typed until it is left; an empty one says so and is not saved. */
function TextEdit({ label, value, single, onSave }: { label: string; value: string; single?: boolean; onSave: (v: string) => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(value);
  const empty = draft.trim() === '';
  const leave = () => {
    if (!empty) onSave(draft.trim());
  };
  const common = { 'aria-label': label, 'aria-invalid': empty || undefined, value: draft, autoFocus: true, onBlur: leave };
  return (
    <>
      {single ? (
        <input {...common} className={styles.field} spellCheck={false} onChange={(e) => setDraft(e.target.value)} />
      ) : (
        <textarea {...common} className={styles.field} rows={Math.min(8, Math.max(2, draft.split('\n').length))} onChange={(e) => setDraft(e.target.value)} />
      )}
      {empty && <span className={styles.err}>{t('persona.empty')}</span>}
    </>
  );
}

/** 口头禅: one pill per phrase; ⋯ opens its phrase and when under the list. A change, an added line once its phrase is typed, or a removed line saves the list. */
function Catchphrases({ items, reset, onSave }: { items: Catchphrase[]; reset: ReactNode; onSave: (v: Catchphrase[]) => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(items);
  const [open, setOpen] = useState<number | null>(null);
  const at = (i: number, c: Catchphrase) => draft.map((x, j) => (j === i ? c : x));
  const done = (list: Catchphrase[]) => onSave(list.filter((c) => c.phrase.trim()).map((c) => ({ phrase: c.phrase.trim(), when: c.when.trim() })));
  const cur = open == null ? undefined : draft[open];
  return (
    <div className={styles.phrases} data-row="persona.catchphrases">
      <ul className={styles.pills} aria-label={t('persona.fields.catchphrases')}>
        {draft.map((c, i) => {
          const label = t('persona.phrase', { n: i + 1 });
          return (
            <li key={i} className={styles.chip} data-open={open === i || undefined}>
              <span className={styles.pill} data-value="pill" title={c.when}>
                {c.phrase}
              </span>
              <IconBtn icon="more" size="sm" label={t('persona.edit', { label })} expanded={open === i} onClick={() => setOpen(open === i ? null : i)} />
              <IconBtn icon="close" size="sm" label={t('persona.remove', { n: i + 1 })} onClick={() => {
                const next = draft.filter((_, j) => j !== i);
                setDraft(next);
                setOpen(null);
                done(next);
              }} />
            </li>
          );
        })}
      </ul>
      <div className={styles.add}>
        <IconBtn icon="plus" size="sm" label={t('persona.add')} onClick={() => {
          setDraft([...draft, { phrase: '', when: '' }]);
          setOpen(draft.length);
        }} />
        {reset}
      </div>
      {open != null && cur && (
        <div className={styles.edit}>
          <input
            className={styles.field}
            aria-label={t('persona.phrase', { n: open + 1 })}
            value={cur.phrase}
            autoFocus
            onChange={(e) => setDraft(at(open, { ...cur, phrase: e.target.value }))}
            onBlur={() => done(draft)}
          />
          <input
            className={styles.field}
            aria-label={t('persona.when', { n: open + 1 })}
            value={cur.when}
            onChange={(e) => setDraft(at(open, { ...cur, when: e.target.value }))}
            onBlur={() => done(draft)}
          />
          <i className={styles.arcs} aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
