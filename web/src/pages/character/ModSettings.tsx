import { useEffect, useRef, useState } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type ModSettingValues } from '../../bridge';
import { Btn, Chips, IconBtn, ReadIssue, SecHead, SRow } from '../../ui';
import { FootBar } from '../../ui/game';
import type { Toast } from '../../shell/feedback';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { settled } from '../../shell/toast';
import { shellReason } from '../../domain/errorText';
import type { ModSettingRow } from './modSettingsTable';
import { RowControl } from '../settings/controls';
import { previewLookChanged } from '../../features/character/usePreview';
import pane from './LookPane.module.css';
import rowStyles from '../../ui/PaneRow.module.css';
import styles from './ModSettings.module.css';

interface ModSettingsProps {
  character: string;
  appearance: string;
  settings: ModSettingRow[];
  /** The mouse can pull garments of this look. */
  garments: boolean;
  /** Why it is read only (角色未运行, 切换中); null when it is not. */
  ro: string | null;
  toast: Toast;
}

interface Change {
  character: string;
  appearance: string;
  settings: ModSettingRow[];
  values: ModSettingValues;
  done: string;
  fail: (reason: string) => string;
}

const GROUPS: ReadonlyArray<Exclude<NonNullable<ModSettingRow['category']>, 'pull'>> = ['clothing', 'accessory', 'hair', 'color', 'other'];
/** What has no switch of its own is a garment that can only be pulled. */
const groupOf = (s: ModSettingRow) => (s.category === 'pull' ? 'clothing' : GROUPS.some((c) => c === s.category) ? s.category : 'other');

/** The two values of a part that is shown or hidden and that the mod does not name. */
const onOff = (s: ModSettingRow) => {
  const off = s.values.find((v) => v.hidden);
  const on = s.values.find((v) => !v.hidden);
  return s.values.length === 2 && on && off && s.values.every((v) => v.name === undefined) ? { on: on.value, off: off.value } : null;
};

const CHANGE = ['mod-settings'];
const rowOf = (c: Change, id: string) => `mod:${c.character}:${c.appearance}:${id}`;

/** Read each time the pane opens, as `avatar_outfit` can change the values meanwhile, and when the user takes something off her by hand. */
const valuesQuery = (character: string) => ({
  queryKey: ['character', 'mod-settings', character],
  queryFn: () => getBridge().avatar.modSettings.get({ character }),
  staleTime: Infinity,
  gcTime: 0,
});

export function ModSettings({ character, appearance, settings, garments, ro, toast }: ModSettingsProps) {
  const { t } = useTranslation(['character', 'common']);
  const qc = useQueryClient();
  const pulls = usePlugins().garment_pull;
  const stored = useQuery(valuesQuery(character));
  useEffect(
    () => getBridge().settings.onChange(() => void qc.invalidateQueries({ queryKey: valuesQuery(character).queryKey }).then(previewLookChanged)),
    [qc, character],
  );
  const change = useMutation({
    mutationKey: CHANGE,
    // One at a time: each sends the whole set over what the one before it left.
    scope: { id: 'mod-settings' },
    mutationFn: async (c: Change) => {
      const saved = (await qc.ensureQueryData(valuesQuery(c.character))).appearances[c.appearance];
      const kept = (s: ModSettingRow) => {
        const v = saved?.[s.id];
        return v !== undefined && s.values.some((x) => x.value === v) ? v : s.default;
      };
      return getBridge().avatar.modSettings.set({
        character: c.character,
        appearance: c.appearance,
        values: Object.fromEntries(c.settings.map((s) => [s.id, c.values[s.id] ?? kept(s)])),
      });
    },
    onSuccess: (res, c) => {
      settled(Object.keys(c.values).map((id) => rowOf(c, id)));
      qc.setQueryData(valuesQuery(c.character).queryKey, (was: typeof stored.data) => was && { appearances: { ...was.appearances, [c.appearance]: res.values } });
      previewLookChanged();
      if (res.adjusted.length === 0) toast(c.done);
    },
    onError: (e, c) => {
      const saved = qc.getQueryData<typeof stored.data>(valuesQuery(c.character).queryKey)?.appearances[c.appearance];
      const lost = c.settings.filter((s) => s.id in c.values && c.values[s.id] !== (saved?.[s.id] ?? s.default));
      toast(c.fail(shellReason(e)), { severity: 'danger', about: lost.map((s) => rowOf(c, s.id)) });
    },
  });
  const putOn = useMutation({
    // After the changes asked before it: the shell saves over what they left.
    scope: { id: 'mod-settings' },
    mutationFn: () => getBridge().avatar.putOn(),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: valuesQuery(character).queryKey });
      previewLookChanged();
      toast(t('mods.putOnDone'));
    },
    onError: (e) => toast(t('mods.putOnFail', { reason: shellReason(e) }), { severity: 'danger' }),
  });
  const pending = useMutationState({ filters: { mutationKey: CHANGE, status: 'pending' }, select: (m) => m.state.variables as Change });
  const [at, setAt] = useState<string>();
  const groupRefs = useRef<Record<string, HTMLElement | null>>({});

  if (stored.isPending) return null;
  const values: ModSettingValues = Object.assign({}, stored.data?.appearances[appearance], ...pending.filter((c) => c.character === character && c.appearance === appearance).map((c) => c.values));
  /** What the model has no name for goes by its place, counted from the second one there. */
  const nameOfRow = (s: ModSettingRow) => {
    if (!s.place) return s.name;
    const n = settings.filter((o) => o.place === s.place).indexOf(s);
    return n > 0 ? `${t(`mods.place.${s.place}`)} ${n + 1}` : t(`mods.place.${s.place}`);
  };
  const value = (s: ModSettingRow) => values[s.id] ?? s.default;
  const moved = (s: ModSettingRow) => value(s) !== s.default;
  const failedRead = stored.isError ? shellReason(stored.error) : null;
  const lockWhy = ro ?? failedRead;
  const off = lockWhy != null;
  const adjusted = change.variables?.appearance === appearance ? change.data?.adjusted : undefined;

  const send = (c: Pick<Change, 'values' | 'done' | 'fail'>) => change.mutateAsync({ character, appearance, settings, ...c }).then(() => true, () => false);

  const reset = (title: string, rows: ModSettingRow[]) => (
    <Btn
      size="sm"
      variant={rows === settings ? 'secondary' : 'ghost'}
      icon="refresh"
      disabled={off || !rows.some(moved)}
      disabledReason={rows.some(moved) ? (lockWhy ?? '') : t('mods.atDefault')}
      onClick={() =>
        void send({
          values: Object.fromEntries(rows.map((s) => [s.id, s.default])),
          done: t('mods.resetDone', { title }),
          fail: (reason) => t('mods.resetFail', { title, reason }),
        })
      }
    >
      {rows === settings ? t('mods.resetAll') : t('common:actions.resetToDefault')}
    </Btn>
  );

  /** Lit: the mouse can take the garment off her. */
  const pull = (s: ModSettingRow) => {
    const why = lockWhy ?? (pulls ? undefined : offReason('garment_pull'));
    const two = onOff(s)!;
    const on = value(s) === two.on;
    const said = (pulls: boolean) => t(pulls ? 'mods.value.pulls' : 'mods.value.stays');
    return (
      <span className={styles.pull} data-on={on || undefined}>
        <IconBtn
          icon="hand"
          shape="disc"
          label={`${nameOfRow(s)} · ${t('mods.pull')}`}
          pressed={on}
          disabled={why !== undefined}
          disabledReason={why}
          onClick={() =>
            void send({
              values: { [s.id]: on ? two.off : two.on },
              done: t('mods.done', { name: nameOfRow(s), value: said(!on) }),
              fail: (reason) => t('mods.fail', { name: nameOfRow(s), reason, value: said(on) }),
            })
          }
        />
      </span>
    );
  };

  const control = (s: ModSettingRow) => {
    const two = onOff(s);
    const options = s.values.map((v) => ({
      value: String(v.value),
      label: v.name ?? (v.hidden ? t('mods.value.hidden') : s.values.length === 2 && s.values.some((x) => x.hidden) ? t('mods.value.shown') : t('mods.value.option', { n: v.value + 1 })),
    }));
    const nameOf = (v: number) => options.find((o) => o.value === String(v))?.label ?? String(v);
    const was = nameOf(value(s));
    return (
      <RowControl
        row={{ id: s.id, label: s.name, kind: two ? 'toggle' : 'select', default: s.default, restart: 'none', options }}
        value={two ? value(s) === two.on : value(s)}
        disabled={off}
        disabledReason={lockWhy ?? undefined}
        onChange={(picked) => {
          const v = two ? (picked ? two.on : two.off) : Number(picked);
          return send({
            values: { [s.id]: v },
            done: t('mods.done', { name: s.name, value: nameOf(v) }),
            fail: (reason) => t('mods.fail', { name: s.name, reason, value: was }),
          });
        }}
      />
    );
  };

  const groups = GROUPS.map((category) => ({ category, title: t(`mods.group.${category}`), rows: settings.filter((s) => groupOf(settings.find((o) => o.id === s.of) ?? s) === category) })).filter((g) => g.rows.length > 0);

  return (
    <div className={pane.look} role="group" aria-label={t('mods.label')}>
      <div className={pane.scroll}>
        {/* Without refetch: this read has no retry key; opening the tab again reads. */}
        <ReadIssue shell q={{ status: stored.status, error: stored.error, data: stored.data, dataUpdatedAt: stored.dataUpdatedAt }} what={t('reads.mods')} />
        <Chips
          label={t('mods.jump')}
          options={groups.map((g) => ({ value: g.category, label: g.title, count: g.rows.filter((s) => !s.of).length, changed: g.rows.some(moved) }))}
          value={at ?? groups[0]?.category ?? null}
          onPick={(c) => {
            setAt(c);
            groupRefs.current[c]?.scrollIntoView({ block: 'start' });
          }}
        />
        {groups.map((g) => (
          <section
            key={g.category}
            ref={(el) => {
              groupRefs.current[g.category] = el;
            }}
            className={styles.group}
            aria-label={g.title}
            onFocus={() => setAt(g.category)}
          >
            <SecHead title={g.title} right={reset(g.title, g.rows)} />
            <div className={rowStyles.stack}>
              {g.rows.filter((s) => !s.of).map((s) => {
                const pulled = s.category === 'pull' ? s : settings.find((o) => o.of === s.id);
                const note = adjusted?.find((a) => a.id === s.id || a.id === pulled?.id);
                return (
                  <SRow
                    key={s.id}
                    id={`mod-${s.id}`}
                    title={nameOfRow(s)}
                    tone="dark"
                    className={rowStyles.row}
                    marks={s.icon && <img className={styles.icon} src={s.icon} alt="" />}
                    desc={note && t(`mods.adjusted.${note.reason}`)}
                    descTone="attention"
                    control={
                      <>
                        {pulled && pull(pulled)}
                        {pulled !== s && control(s)}
                      </>
                    }
                  />
                );
              })}
            </div>
          </section>
        ))}
      </div>
      <FootBar
        label={t('look.actions')}
        actions={
          <>
            {garments && (
              <Btn size="sm" icon="outfit" disabled={off || putOn.isPending} disabledReason={lockWhy ?? undefined} onClick={() => putOn.mutate()}>
                {t('mods.putOn')}
              </Btn>
            )}
            {reset(t('mods.allSwitches'), settings)}
          </>
        }
      />
    </div>
  );
}
