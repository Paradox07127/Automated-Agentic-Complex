// 角色 › 设定：她的六项人设，读角色包原文，改了离开即存为她的绑定覆盖（PUT /characters/:id/binding 整份替换）。
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, put, seg } from '../../bridge/agentd';
import type { Toast } from '../../shell/feedback';
import { ErrBar, Field, IconBtn, Skel, SRow, TextArea } from '../../ui';
import { failure } from './api';
import { Panel } from './Panel';
import { useAppTheme } from './useAppTheme';
import rowStyles from './SettingRows.module.css';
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
const TEXT_KEYS = ['user_title', 'identity', 'personality', 'relationship'] as const;

/** GET and PUT /characters/:id/binding's persona: the user's overrides and her package's text in the reply language. */
interface WirePersona {
  overrides: Partial<Persona>;
  defaults: Persona;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function PersonaPane({ character, toast }: { character: string; toast: Toast }) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const key = ['character', 'persona', character];
  const q = useQuery({ queryKey: key, queryFn: () => get<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`).then((b) => b.persona), enabled: character !== '' });
  const theme = useAppTheme() ?? 'dark';

  /** Saves `overrides` whole; none left clears the persona override. */
  const save = (overrides: Partial<Persona>) =>
    put<{ persona: WirePersona }>(`/characters/${seg(character)}/binding`, { persona: Object.keys(overrides).length ? { overrides } : null }).then(
      (b) => qc.setQueryData(key, b.persona),
      (e: unknown) => toast(t('persona.saveFailed', { reason: failure(e).text })),
    );

  if (q.isError) return <Panel tabs={[{ id: 'persona', label: t('persona.tab'), icon: 'user' }]} value="persona" onTab={() => {}} pane="persona"><ErrBar message={t('persona.readFailed', { reason: failure(q.error).text })} /></Panel>;
  const p = q.data;
  /** `value` for `k`: an override equal to her package's text is dropped. */
  const set = (k: Key, value: Persona[Key]) => {
    if (!p) return;
    const { [k]: _old, ...rest } = p.overrides;
    if (same(value, (p.overrides[k] ?? p.defaults[k]))) return;
    void save(same(value, p.defaults[k]) ? rest : { ...rest, [k]: value });
  };
  const row = (k: Key, control: ReactNode) => {
    const title = t(`persona.fields.${k}`);
    const changed = p != null && Object.hasOwn(p.overrides, k);
    return (
      <SRow
        key={k}
        id={`persona.${k}`}
        title={title}
        className={rowStyles.row}
        data-theme={theme}
        data-row={`persona.${k}`}
        modified={changed}
        tall
        wrap
        control={
          changed && (
            <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: title })} onClick={() => {
              const { [k]: _gone, ...rest } = p.overrides;
              void save(rest);
            }} />
          )
        }
      >
        {control}
      </SRow>
    );
  };

  return (
    <Panel tabs={[{ id: 'persona', label: t('persona.tab'), icon: 'user' }]} value="persona" onTab={() => {}} pane="persona">
      {!p ? (
        <Skel rows={6} />
      ) : (
        <div className={styles.rows} key={JSON.stringify(p.overrides)}>
          {TEXT_KEYS.map((k) => row(k, <TextRow label={t(`persona.fields.${k}`)} value={p.overrides[k] ?? p.defaults[k]} single={k === 'user_title'} onSave={(v) => set(k, v)} />))}
          {row('tone_rules', <TextRow label={t('persona.fields.tone_rules')} value={(p.overrides.tone_rules ?? p.defaults.tone_rules).join('\n')} onSave={(v) => set('tone_rules', v.split('\n').map((l) => l.trim()).filter(Boolean))} />)}
          {row('catchphrases', <Catchphrases items={p.overrides.catchphrases ?? p.defaults.catchphrases} onSave={(v) => set('catchphrases', v)} />)}
        </div>
      )}
    </Panel>
  );
}

/** A text kept as typed until it is left; an empty one says so and is not saved. */
function TextRow({ label, value, single, onSave }: { label: string; value: string; single?: boolean; onSave: (v: string) => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(value);
  const empty = draft.trim() === '';
  const leave = () => {
    if (!empty) onSave(draft.trim());
  };
  return single ? (
    <Field label={label} value={draft} invalid={empty} error={t('persona.empty')} onChange={setDraft} onBlur={leave} />
  ) : (
    <TextArea label={label} value={draft} autoGrow maxRows={8} invalid={empty} error={t('persona.empty')} onChange={setDraft} onBlur={leave} />
  );
}

/** 口头禅: a phrase and when she says it per line; a change, an added line once its phrase is typed, or a removed line saves the list. */
function Catchphrases({ items, onSave }: { items: Catchphrase[]; onSave: (v: Catchphrase[]) => void }) {
  const { t } = useTranslation('character');
  const [draft, setDraft] = useState(items);
  const at = (i: number, c: Catchphrase) => draft.map((x, j) => (j === i ? c : x));
  const done = (list: Catchphrase[]) => onSave(list.filter((c) => c.phrase.trim()).map((c) => ({ phrase: c.phrase.trim(), when: c.when.trim() })));
  return (
    <ul className={styles.phrases} aria-label={t('persona.fields.catchphrases')}>
      {draft.map((c, i) => (
        <li key={i}>
          <Field label={t('persona.phrase', { n: i + 1 })} value={c.phrase} onChange={(v) => setDraft(at(i, { ...c, phrase: v }))} onBlur={() => done(draft)} />
          <Field label={t('persona.when', { n: i + 1 })} value={c.when} onChange={(v) => setDraft(at(i, { ...c, when: v }))} onBlur={() => done(draft)} />
          <IconBtn icon="close" size="sm" label={t('persona.remove', { n: i + 1 })} onClick={() => {
            const next = draft.filter((_, j) => j !== i);
            setDraft(next);
            done(next);
          }} />
        </li>
      ))}
      <li>
        <IconBtn icon="plus" size="sm" label={t('persona.add')} onClick={() => setDraft([...draft, { phrase: '', when: '' }])} />
      </li>
    </ul>
  );
}
