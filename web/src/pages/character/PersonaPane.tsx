// 角色 › 设定：角色的五项人设和口头禅在一张档案卡上，读角色包原文，改了离开即存为绑定覆盖（PUT /characters/:id/binding 整份替换）。
import { useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put, seg } from '../../bridge/agentd';
import type { CharacterBindingResponse } from '../../bridge/agentd-routes.generated';
import type { Toast } from '../../shell/feedback';
import { ErrBar, Skel } from '../../ui';
import { DocCard, DocList, DocRow, PhraseRow, RowMenu, type RowMenuItem } from '../../ui/game';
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

/** GET and PUT /characters/:id/binding's persona: the user's overrides and her package's text in the reply language, without the
 *  fields its card does not have. */
interface WirePersona {
  overrides: Partial<Persona>;
  defaults: Partial<Persona>;
}
const BLANK: Persona = { user_title: '', identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] };

/** A link's fields (`?edit=`, `?more=`): the one open to type in and the one whose ··· menu is open. */
export interface PersonaOpen {
  edit: string | null;
  more: string | null;
}

const textKey = (v: string | null | undefined): TextKey | null => ((TEXT_KEYS as readonly string[]).includes(v ?? '') ? (v as TextKey) : null);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 说话's rules read as one paragraph: a rule that ends in a CJK stop runs on, any other is followed by a space. */
const paragraph = (rules: string[]) => rules.map((r, i) => (i === rules.length - 1 || /[。！？]$/.test(r) ? r : `${r} `)).join('');

export function PersonaPane({ character, toast, open: linked }: { character: string; toast: Toast; open?: PersonaOpen }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const key = ['character', 'persona', character];
  const q = useQuery({ queryKey: key, queryFn: () => get<CharacterBindingResponse>(`/characters/${seg(character)}/binding`).then((b) => b.persona), enabled: character !== '' });
  const [open, setOpen] = useState<TextKey | null>(() => textKey(linked?.edit));
  // The field whose ··· menu is open.
  const [menu, setMenu] = useState<TextKey | null>(() => textKey(linked?.more));

  // A PUT replaces the overrides whole, so each waits for the one before and starts from what it saved.
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /** Saves `next` of the saved overrides whole; none left clears the persona override. */
  const save = (next: (saved: Partial<Persona>) => Partial<Persona>): Promise<boolean> => {
    const run = queue.current.then(() => {
      const overrides = next(qc.getQueryData<WirePersona>(key)?.overrides ?? {});
      return put<CharacterBindingResponse>(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }).then(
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
    });
    queue.current = run;
    return run;
  };

  const panel = (body: ReactNode) => (
    <Panel label={t('persona.title')} pane="persona">
      {body}
    </Panel>
  );
  if (q.isError) return panel(<ErrBar message={t('persona.readFailed', { reason: failure(q.error).text })} onRetry={() => void q.refetch()} />);
  const p = q.data;
  if (!p) return panel(<Skel rows={6} />);
  const defaults = { ...BLANK, ...p.defaults };
  /** `value` for `k`: an override equal to her package's text is dropped. */
  const set = (k: Key, value: Persona[Key]) => {
    if (same(value, p.overrides[k] ?? defaults[k])) return Promise.resolve(true);
    return save((saved) => {
      const { [k]: _old, ...rest } = saved;
      return same(value, defaults[k]) ? rest : { ...rest, [k]: value };
    });
  };
  const changed = (k: Key) => Object.hasOwn(p.overrides, k);
  const restore = (k: Key): RowMenuItem => ({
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
    <DocCard title={t('persona.title')} key={character}>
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
              onMore={() => setMenu((m) => (m === k ? null : k))}
              value={
                on ? (
                  <TextEdit
                    label={title}
                    value={value}
                    single={k === 'user_title'}
                    // An open menu keeps the focus: taking it would leave, and so close, this field at once.
                    focus={menu == null}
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
            {menu === k && <RowMenu label={t('persona.more', { label: title })} items={[restore(k)]} onClose={() => setMenu(null)} />}
          </div>
        );
      })}
      <Catchphrases items={p.overrides.catchphrases ?? defaults.catchphrases} restore={restore('catchphrases')} onSave={(v) => set('catchphrases', v)} />
    </DocCard>,
  );
}

/** A text kept as typed until it is left and saved; one emptied says so, is not saved and stays open, as does one whose save failed. */
function TextEdit({ label, value, single, focus, onSave, onDone }: { label: string; value: string; single?: boolean; focus: boolean; onSave: (v: string) => Promise<boolean>; onDone: () => void }) {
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
  const common = { 'aria-label': label, 'aria-invalid': empty || undefined, 'aria-busy': saving || undefined, disabled: saving, value: draft, autoFocus: focus, onBlur: leave, onKeyDown };
  return (
    <>
      {single ? (
        <input {...common} className={styles.input} spellCheck={false} onChange={(e) => setDraft(e.target.value)} />
      ) : (
        <textarea {...common} className={styles.input} rows={1} onChange={(e) => setDraft(e.target.value)} />
      )}
      {empty && <span className={styles.err}>{t('persona.empty')}</span>}
    </>
  );
}

/** 口头禅: one white capsule per phrase, the phrase and when it is said, then the outlined 添加口头禅. 编辑 in a phrase's ··· turns it
 *  into the phrase and its time to type; leaving them saves the list, as do an added line once its phrase is typed and a removed one. */
function Catchphrases({ items, restore, onSave }: { items: Catchphrase[]; restore: RowMenuItem; onSave: (v: Catchphrase[]) => Promise<boolean> }) {
  const { t } = useTranslation(['character', 'common']);
  const [draft, setDraft] = useState(items);
  const [open, setOpen] = useState<number | null>(null);
  const [menu, setMenu] = useState<number | null>(null);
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
      if (rev.current !== mine) return;
      if (!ok) setDraft(before);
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
      <DocList label={t('persona.fields.catchphrases')}>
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
              <PhraseRow text={c.phrase} {...(c.when ? { when: c.when } : {})} onMore={() => setMenu((m) => (m === i ? null : i))} />
              {menu === i && (
                <RowMenu
                  label={t('persona.more', { label })}
                  items={[
                    { label: t('common:actions.edit'), onSelect: () => setOpen(i) },
                    { label: t('persona.remove', { n: i + 1 }), danger: true, onSelect: () => remove(i) },
                    restore,
                  ]}
                  onClose={() => setMenu(null)}
                />
              )}
            </div>
          );
        })}
        <PhraseRow
          add
          text={t('persona.add')}
          onAdd={() => {
            ++rev.current;
            setDraft([...draft, { phrase: '', when: '' }]);
            setOpen(draft.length);
          }}
        />
      </DocList>
    </div>
  );
}
