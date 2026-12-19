// 角色 › 设定：角色的五项人设和口头禅在一张档案卡上，读角色包原文，改了离开即存为绑定覆盖（PUT /characters/:id/binding 整份替换）。
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put, seg } from '../../bridge/agentd';
import type { Toast } from '../../shell/feedback';
import { Btn, ErrBar, Menu, Pill, Skel, ValueChip, type MenuItem } from '../../ui';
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

/** GET and PUT /characters/:id/binding's persona: the user's overrides and her package's text in the reply language. */
interface WirePersona {
  overrides: Partial<Persona>;
  defaults: Persona;
}

/** 已改 and the ··· menu at a field's right end, given the menu's own entries before 恢复角色包原文. */
type Tail = (k: Key, label: string, more: MenuItem[]) => ReactNode;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function PersonaPane({ character, toast }: { character: string; toast: Toast }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const key = ['character', 'persona', character];
  const q = useQuery({ queryKey: key, queryFn: () => get<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`).then((b) => b.persona), enabled: character !== '' });
  const [open, setOpen] = useState<TextKey | null>(null);

  /** Saves `overrides` whole; none left clears the persona override. */
  const save = (overrides: Partial<Persona>): Promise<boolean> =>
    put<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }).then(
      (b) => {
        qc.setQueryData(key, b.persona);
        toast(t('persona.saved'));
        return true;
      },
      (e: unknown) => {
        toast(t('persona.saveFailed', { reason: failure(e).text }), { severity: 'danger' });
        return false;
      },
    );

  const panel = (body: ReactNode) => (
    <Panel title={t('persona.title')} pane="persona">
      {body}
    </Panel>
  );
  if (q.isError) return panel(<ErrBar message={t('persona.readFailed', { reason: failure(q.error).text })} onRetry={() => void q.refetch()} />);
  const p = q.data;
  if (!p) return panel(<Skel rows={6} />);
  /** `value` for `k`: an override equal to her package's text is dropped. */
  const set = (k: Key, value: Persona[Key]) => {
    const { [k]: _old, ...rest } = p.overrides;
    if (same(value, (p.overrides[k] ?? p.defaults[k]))) return Promise.resolve(true);
    return save(same(value, p.defaults[k]) ? rest : { ...rest, [k]: value });
  };
  const reset = (k: Key) => {
    const { [k]: _gone, ...rest } = p.overrides;
    void save(rest);
  };
  const changed = (k: Key) => Object.hasOwn(p.overrides, k);
  const tail: Tail = (k, label, more) => (
    <span className={styles.tail}>
      {changed(k) && <Pill tone="neutral">{t('persona.changed')}</Pill>}
      <Menu
        icon="more"
        align="right"
        label={t('persona.more', { label })}
        items={[...more, { kind: 'item', label: t('persona.restore'), disabled: !changed(k), reason: t('persona.asPackage'), onSelect: () => reset(k) }]}
      />
    </span>
  );

  return panel(
    <div className={styles.sheet} data-theme="dark" key={character}>
      <div className={styles.fields}>
        {TEXT_KEYS.map((k) => {
          const title = t(`persona.fields.${k}`);
          const rules = k === 'tone_rules';
          const value = rules ? (p.overrides.tone_rules ?? p.defaults.tone_rules).join('\n') : (p.overrides[k] ?? p.defaults[k]);
          const on = open === k;
          return (
            <div key={k} className={styles.row} data-row={`persona.${k}`} data-open={on || undefined} data-modified={changed(k) || undefined}>
              <span className={styles.k}>{title}</span>
              {on ? (
                <span className={styles.edit}>
                  <TextEdit
                    label={title}
                    value={value}
                    single={k === 'user_title'}
                    onSave={(v) => (rules ? set('tone_rules', v.split('\n').map((l) => l.trim()).filter(Boolean)) : set(k, v))}
                    onDone={() => setOpen((o) => (o === k ? null : o))}
                  />
                </span>
              ) : (
                <ValueKey label={t('persona.edit', { label: title })} value={value} onOpen={() => setOpen(k)} />
              )}
              {tail(k, title, [{ kind: 'item', label: t('common:actions.edit'), onSelect: () => setOpen(k) }])}
            </div>
          );
        })}
      </div>
      <Catchphrases items={p.overrides.catchphrases ?? p.defaults.catchphrases} tail={tail} onSave={(v) => set('catchphrases', v)} />
    </div>,
  );
}

/** A field's text, read whole and left aligned; pressing it opens the field in place. */
function ValueKey({ label, value, onOpen }: { label: string; value: string; onOpen: () => void }) {
  const id = useId();
  return (
    <button type="button" className={styles.v} aria-label={label} aria-describedby={id} onClick={onOpen}>
      <span id={id} data-value="line">
        {value}
      </span>
    </button>
  );
}

/** A text kept as typed until it is left and saved; an empty one says so, is not saved and stays open, as does one whose save failed. */
function TextEdit({ label, value, single, onSave, onDone }: { label: string; value: string; single?: boolean; onSave: (v: string) => Promise<boolean>; onDone: () => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const empty = draft.trim() === '';
  const leave = () => {
    if (empty || saving) return;
    setSaving(true);
    void onSave(draft.trim()).then((ok) => {
      setSaving(false);
      if (ok) onDone();
    });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !saving) {
      e.preventDefault();
      onDone();
    }
  };
  const common = { 'aria-label': label, 'aria-invalid': empty || undefined, 'aria-busy': saving || undefined, disabled: saving, value: draft, autoFocus: true, onBlur: leave, onKeyDown };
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

/** 口头禅: one white capsule per phrase, the phrase and when it is said; pressing one opens both under the list. A change, an
 *  added line once its phrase is typed, or a removed line saves the list. */
function Catchphrases({ items, tail, onSave }: { items: Catchphrase[]; tail: Tail; onSave: (v: Catchphrase[]) => Promise<boolean> }) {
  const { t } = useTranslation(['character', 'common']);
  const [draft, setDraft] = useState(items);
  const [open, setOpen] = useState<number | null>(null);
  // A saved or restored list replaces the draft only while no phrase is open.
  const [seen, setSeen] = useState(items);
  if (seen !== items) {
    setSeen(items);
    if (open == null) setDraft(items);
  }
  const at = (i: number, c: Catchphrase) => draft.map((x, j) => (j === i ? c : x));
  const done = (list: Catchphrase[], fallback?: Catchphrase[]) =>
    void onSave(list.filter((c) => c.phrase.trim()).map((c) => ({ phrase: c.phrase.trim(), when: c.when.trim() }))).then((ok) => {
      if (!ok && fallback) setDraft(fallback);
    });
  const cur = open == null ? undefined : draft[open];
  const title = t('persona.fields.catchphrases');
  const remove = (i: number) => {
    const before = draft;
    const next = draft.filter((_, j) => j !== i);
    setDraft(next);
    setOpen(null);
    done(next, before);
  };
  return (
    <div className={styles.phrases} data-row="persona.catchphrases">
      <div className={styles.ph}>
        <span className={styles.k}>{title}</span>
        {tail('catchphrases', title, [])}
      </div>
      <ul className={styles.pills} aria-label={title}>
        {draft.map((c, i) => {
          const label = t('persona.phrase', { n: i + 1 });
          return (
            <li key={i} className={styles.pp}>
              <ValueChip value={c.phrase} {...(c.when ? { note: c.when } : {})} title={t('persona.edit', { label })} expanded={open === i} onClick={() => setOpen(open === i ? null : i)} />
              <Menu
                icon="more"
                align="right"
                label={t('persona.more', { label })}
                items={[
                  { kind: 'item', label: t('common:actions.edit'), onSelect: () => setOpen(i) },
                  { kind: 'item', label: t('persona.remove', { n: i + 1 }), danger: true, onSelect: () => remove(i) },
                ]}
              />
            </li>
          );
        })}
      </ul>
      <span className={styles.add}>
        <Btn
          size="sm"
          onClick={() => {
            setDraft([...draft, { phrase: '', when: '' }]);
            setOpen(draft.length);
          }}
        >
          {t('persona.add')}
        </Btn>
      </span>
      {open != null && cur && (
        <div className={styles.phEdit}>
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
        </div>
      )}
    </div>
  );
}
