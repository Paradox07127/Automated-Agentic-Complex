import { useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put, seg } from '../../bridge/agentd';
import type { CharacterBindingResponse } from '../../bridge/agentd-routes.generated';
import type { Toast } from '../../shell/feedback';
import { changedRows, settled } from '../../shell/toast';
import { navigate } from '../../shell/nav';
import { Icon, Menu, ReadIssue, Skel, type MenuItem } from '../../ui';
import { KitGlyph, PanelHead } from '../../ui/game';
import { explain } from '../../domain/errorText';
import { Panel } from './Panel';
import styles from './PersonaPane.module.css';

interface Catchphrase {
  phrase: string;
  when: string;
}

/** The card fields agentd lets a character's binding override (character/binding.py), in the order the pane draws them. */
interface Persona {
  identity: string;
  personality: string;
  relationship: string;
  tone_rules: string[];
  catchphrases: Catchphrase[];
}
type Key = keyof Persona;
const TEXT_KEYS = ['identity', 'personality', 'relationship', 'tone_rules'] as const;
type TextKey = (typeof TEXT_KEYS)[number];

interface WirePersona {
  overrides: Partial<Persona>;
  defaults: Partial<Persona>;
  /** What she calls the user now; `fact_id` the memory that says so, null while only her persona does. */
  user_title: { text: string; fact_id: string | null };
}
const BLANK: Persona = { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] };

const textKey = (v: string | null | undefined): TextKey | null => ((TEXT_KEYS as readonly string[]).includes(v ?? '') ? (v as TextKey) : null);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 说话's rules read as one paragraph: a rule that ends in a CJK stop runs on, any other is followed by a space. */
const paragraph = (rules: string[]) => rules.map((r, i) => (i === rules.length - 1 || /[。！？]$/.test(r) ? r : `${r} `)).join('');

export function PersonaPane({ character, toast, open: linked }: { character: string; toast: Toast; open?: string | null | undefined }) {
  const { t } = useTranslation(['character', 'common', 'memory']);
  const qc = useQueryClient();
  const key = ['character', 'persona', character];
  const q = useQuery({ queryKey: key, queryFn: () => get<CharacterBindingResponse>(`/characters/${seg(character)}/binding`).then((b) => b.persona), enabled: character !== '' });
  const [open, setOpen] = useState<TextKey | null>(() => textKey(linked));

  // A PUT replaces the overrides whole, so each waits for the one before and starts from what it saved.
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /** Saves `next` of the saved overrides whole; none left clears the persona override. */
  const save = (next: (saved: Partial<Persona>) => Partial<Persona>): Promise<boolean> => {
    const run = queue.current.then(() => {
      const saved = qc.getQueryData<WirePersona>(key)?.overrides ?? {};
      const overrides = next(saved);
      const about = changedRows('persona', { [character]: saved }, { [character]: overrides });
      return put<CharacterBindingResponse>(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }).then(
        (b) => {
          qc.setQueryData(key, b.persona);
          settled(about);
          toast(t('persona.saved'));
          return true;
        },
        (e: unknown) => {
          toast(t('persona.saveFailed', { reason: explain(e).text }), { severity: 'danger', about });
          return false;
        },
      );
    });
    queue.current = run;
    return run;
  };

  const panel = (body: ReactNode) => (
    <Panel label={t('persona.title')} pane="persona">
      <ReadIssue q={q} what={t('persona.title')} />
      {body}
    </Panel>
  );
  const p = q.data;
  if (!p) return panel(<Skel rows={6} still={q.isError} />);
  const defaults = { ...BLANK, ...p.defaults };
  const name = p.user_title;
  /** `value` for `k`: an override equal to her package's text is dropped. */
  const set = (k: Key, value: Persona[Key]) => {
    if (same(value, p.overrides[k] ?? defaults[k])) return Promise.resolve(true);
    return save((saved) => {
      const { [k]: _old, ...rest } = saved;
      return same(value, defaults[k]) ? rest : { ...rest, [k]: value };
    });
  };
  const changed = (k: Key) => Object.hasOwn(p.overrides, k);
  const restore = (k: Key): MenuItem => ({
    kind: 'item',
    label: t('persona.restore'),
    disabled: !changed(k),
    reason: t('persona.asPackage'),
    onSelect: () => {
      void save((saved) => {
        const { [k]: _gone, ...rest } = saved;
        return rest;
      });
    },
  });

  return panel(
    <section className={styles.doc} data-stub="DocCard" aria-label={t('persona.title')} key={character}>
      <PanelHead title={t('persona.title')} icon={<KitGlyph name="icon_profile_record_2" size={16} />} />
      <div className={styles.field} data-row="persona.user_title">
        <DocRow
          label={t('persona.fields.user_title')}
          value={
            <button type="button" className={`${styles.v} ${styles.go}`} data-value="line" aria-label={t('persona.inMemory', { label: t('persona.fields.user_title') })} onClick={() => navigate(name.fact_id ? { page: 'memory', sel: name.fact_id } : { page: 'memory', view: 'about' })}>
              {name.text || <span className={styles.blank}>{t('memory:plate.noName')}</span>}
              <Icon name="chev" size={12} />
            </button>
          }
        />
      </div>
      {TEXT_KEYS.map((k) => {
        const title = t(`persona.fields.${k}`);
        const rules = k === 'tone_rules';
        const lines = rules ? (p.overrides.tone_rules ?? defaults.tone_rules) : null;
        const value = lines ? lines.join('\n') : (p.overrides[k as Exclude<TextKey, 'tone_rules'>] ?? defaults[k as Exclude<TextKey, 'tone_rules'>]);
        const on = open === k;
        return (
          <div key={k} className={styles.field} data-row={`persona.${k}`} data-open={on || undefined} data-modified={changed(k) || undefined}>
            <DocRow
              label={title}
              changed={changed(k)}
              editing={on}
              menu={<Menu look="dots" align="right" size="md" label={t('persona.more', { label: title })} items={[restore(k)]} />}
              value={
                on ? (
                  <TextEdit
                    label={title}
                    value={value}
                    onSave={(v) => (rules ? set('tone_rules', v.split('\n').map((l) => l.trim()).filter(Boolean)) : set(k, v))}
                    onDone={() => setOpen((o) => (o === k ? null : o))}
                  />
                ) : (
                  <button type="button" className={styles.v} data-value="line" aria-label={t('persona.edit', { label: title })} onClick={() => setOpen(k)}>
                    {(lines ? paragraph(lines) : value) || <span className={styles.blank}>{t('persona.blank')}</span>}
                  </button>
                )
              }
            />
          </div>
        );
      })}
      <Catchphrases items={p.overrides.catchphrases ?? defaults.catchphrases} restore={restore('catchphrases')} onSave={(v) => set('catchphrases', v)} />
    </section>,
  );
}

function TextEdit({ label, value, onSave, onDone }: { label: string; value: string; onSave: (v: string) => Promise<boolean>; onDone: () => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const blank = draft.trim() === '';
  const empty = blank && value.trim() !== '';
  const leave = () => {
    if (empty || saving) return;
    if (blank) return onDone();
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
      <textarea {...common} className={styles.input} rows={1} onChange={(e) => setDraft(e.target.value)} />
      {empty && <span className={styles.err}>{t('persona.empty')}</span>}
    </>
  );
}

function Catchphrases({ items, restore, onSave }: { items: Catchphrase[]; restore: MenuItem; onSave: (v: Catchphrase[]) => Promise<boolean> }) {
  const { t } = useTranslation(['character', 'common']);
  const [draft, setDraft] = useState(items);
  const [open, setOpen] = useState<number | null>(null);
  // A saved or restored list replaces the draft only while no phrase is open.
  const [seen, setSeen] = useState(items);
  if (seen !== items) {
    setSeen(items);
    if (open == null) setDraft(items);
  }
  // Counts the user's edits: a failed save puts its list back only if none came after it, as a newer draft already holds its change.
  const rev = useRef(0);
  const at = (i: number, c: Catchphrase) => {
    ++rev.current;
    return draft.map((x, j) => (j === i ? c : x));
  };
  const done = (list: Catchphrase[]) => onSave(list.filter((c) => c.phrase.trim()).map((c) => ({ phrase: c.phrase.trim(), when: c.when.trim() })));
  const remove = (i: number) => {
    const before = draft;
    const next = draft.filter((_, j) => j !== i);
    const mine = ++rev.current;
    setDraft(next);
    setOpen(null);
    void done(next).then((ok) => {
      if (!ok && rev.current === mine) setDraft(before);
    });
  };
  // Focus leaving the open phrase's two boxes closes it and saves the list; a phrase left empty goes. One whose save failed opens again as typed.
  const leave = (e: FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    const i = open;
    const mine = ++rev.current;
    setOpen(null);
    setDraft(draft.filter((c) => c.phrase.trim()));
    void done(draft).then((ok) => {
      if (ok || rev.current !== mine) return;
      setDraft(draft);
      setOpen(i);
    });
  };
  return (
    <div data-row="persona.catchphrases">
      <div className={styles.phrases} data-stub="DocList" role="group" aria-label={t('persona.fields.catchphrases')}>
        <div className={styles.phrasesName} aria-hidden="true">
          {t('persona.fields.catchphrases')}
        </div>
        {draft.map((c, i) => {
          const label = t('persona.phrase', { n: i + 1 });
          return open === i ? (
            <div key={i} className={styles.field} onBlur={leave}>
              <DocRow
                label={t('persona.line', { n: i + 1 })}
                editing
                value={
                  <span className={styles.pair}>
                    <input className={styles.input} aria-label={label} value={c.phrase} autoFocus onChange={(e) => setDraft(at(i, { ...c, phrase: e.target.value }))} />
                    <input className={styles.input} aria-label={t('persona.when', { n: i + 1 })} value={c.when} onChange={(e) => setDraft(at(i, { ...c, when: e.target.value }))} />
                  </span>
                }
              />
            </div>
          ) : (
            <div key={i} className={styles.field}>
              <div className={styles.pp} data-stub="PhraseRow">
                <b title={c.phrase}>{c.phrase}</b>
                {c.when && <small>{c.when}</small>}
                <span className={styles.ppMore}>
                  <Menu
                    look="dots"
                    align="right"
                    label={t('persona.more', { label })}
                    size="lg"
                    items={[
                      { kind: 'item', label: t('common:actions.edit'), onSelect: () => setOpen(i) },
                      { kind: 'item', label: t('persona.remove', { n: i + 1 }), danger: true, onSelect: () => remove(i) },
                      restore,
                    ]}
                  />
                </span>
              </div>
            </div>
          );
        })}
        <div className={styles.pp} data-stub="PhraseRow" data-add="">
          <button
            type="button"
            onClick={() => {
              ++rev.current;
              setDraft([...draft, { phrase: '', when: '' }]);
              setOpen(draft.length);
            }}
          >
            ＋ {t('persona.add')}
          </button>
        </div>
      </div>
    </div>
  );
}

function DocRow({ label, value, changed, editing, menu }: { label: string; value: ReactNode; changed?: boolean; editing?: boolean; menu?: ReactNode }) {
  const { t } = useTranslation('game');
  return (
    <div className={styles.entry} data-stub="DocRow" data-editing={editing || undefined}>
      <span className={styles.name}>{label}</span>
      <div className={styles.value}>{value}</div>
      <span className={styles.end}>
        {!editing && changed && <span className={styles.edited}>{t('changed')}</span>}
        {!editing && menu && <span className={styles.more}>{menu}</span>}
      </span>
    </div>
  );
}
