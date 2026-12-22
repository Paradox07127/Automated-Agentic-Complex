// 角色页「模组设置」: the current appearance's switches from agentd's table (C6), each change sent through avatar.modSettings.set.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ModSettingAdjusted, type ModSettingValues } from '../../bridge';
import { Btn, ErrBar, FilterChips, Icon, Kbd, SecHead, SRow, Switch } from '../../ui';
import { FootBar, Stepper } from '../../ui/game';
import { useAppTheme } from './useAppTheme';
import { useCompact } from './compact';
import type { Toast } from '../../shell/feedback';
import { bridgeFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { SHOWN_NAMES, type ModSettingRow } from './modSettingsTable';
import { previewLookChanged } from '../../features/character/usePreview';
import head from './ModCard.module.css';
import rowStyles from './SettingRows.module.css';
import styles from './ModSettings.module.css';

interface ModSettingsProps {
  character: string;
  appearance: { id: string; name: string };
  /** The appearance's switches from the table. */
  settings: ModSettingRow[];
  /** Why it is read only (角色未运行, 切换中); null when it is not. */
  ro: string | null;
  toast: Toast;
}

const adjusted = (r: ModSettingAdjusted['reason']) => i18next.t(`character:mods.adjusted.${r}`);

const why = (e: unknown) => {
  const code = bridgeFailure(e).code;
  return i18next.t(code === 'failed' ? 'character:mods.refused' : code === 'not_implemented' ? 'character:mods.notSupported' : 'features:character.rendererNoResponse');
};

const nameOf = (s: ModSettingRow, v: number) => s.values.find((x) => x.value === v)?.name ?? String(v);

/** Groups in drawing order; a switch without a category, or with one this page does not know, is 其他. */
const GROUPS: ReadonlyArray<NonNullable<ModSettingRow['category']>> = ['clothing', 'accessory', 'hair', 'color', 'other'];
const groupOf = (s: ModSettingRow) => (GROUPS.some((c) => c === s.category) ? s.category : 'other');

/** The importer names the two values of a part that can be hidden 显示 and 隐藏. */
const shownValue = (s: ModSettingRow) => {
  const on = s.values.find((x) => x.name === SHOWN_NAMES.on);
  const off = s.values.find((x) => x.name === SHOWN_NAMES.off);
  return s.values.length === 2 && on && off ? { on: on.value, off: off.value } : null;
};

/** One send: the values it changes, the words for the card, the toast and the rollback, and where the rollback bar goes (a row, a group, or under the card). */
interface Change {
  values: Record<string, number>;
  what: string;
  done: string;
  fail: (reason: string) => string;
  at: string | null;
}

/** What a press or a click does, on the values of the render it runs in. */
interface Acts {
  pick: (s: ModSettingRow, v: number) => void;
  reset: (title: string, rows: ModSettingRow[], at: string | null) => void;
  flip: (s: ModSettingRow) => void;
  step: (s: ModSettingRow, by: -1 | 1) => void;
  turn: (s: ModSettingRow) => void;
  send: (c: Change) => void;
}

/** The category chips, one heading per category over its rows, then the foot bar: the keys, how the preview stands and 全部恢复默认; ↑↓ pick a row, ←→ change it, X goes back to its last value. */
export function ModSettings({ character, appearance, settings, ro, toast }: ModSettingsProps) {
  const { t } = useTranslation(['character', 'common']);
  const id = appearance.id;
  const [stored, setStored] = useState<{ character: string; values: Record<string, ModSettingValues> }>();
  // Why the stored values could not be read: until a read succeeds the rows are read only, or a change would send defaults for the rest.
  const [unread, setUnread] = useState<{ character: string; why: string } | null>(null);
  const [reads, setReads] = useState(0);
  const [marks, setMarks] = useState<{ appearance: string; notes: Record<string, string>; fail: (Change & { text: string }) | null }>();
  const [run, setRun] = useState<{ ids: string[]; what: string } | null>(null);
  // Each row's value before its last change this session: the other end of 对比.
  const [prev, setPrev] = useState<{ appearance: string; values: Record<string, number> }>();
  const [cur, setCur] = useState<string>();
  const [at, setAt] = useState<string>();
  // The row itself holds focus (the keys act on it): the row's focus frame.
  const [focused, setFocused] = useState<string | null>(null);
  const compact = useCompact();
  // Rows on the window's theme, as the settings page draws them; no theme set reads as the dark default.
  const theme = useAppTheme();
  const root = useRef<HTMLDivElement>(null);
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // A press or click while a change is applied waits here, tagged with the appearance it was made on; each runs in order once the one before answers.
  const sending = useRef(false);
  const queue = useRef<Array<{ of: string; act: (a: Acts) => void }>>([]);
  const acts = useRef<Acts | null>(null);
  const place = `${character}\n${appearance.id}`;

  useEffect(() => {
    while (!sending.current && queue.current.length > 0) {
      const q = queue.current.shift()!;
      if (q.of === place && acts.current) q.act(acts.current);
    }
  });

  useEffect(() => {
    let live = true;
    void getBridge()
      .avatar.modSettings.get({ character })
      .then(
        (res) => {
          if (!live) return;
          setStored({ character, values: res.appearances });
          setUnread(null);
        },
        (e: unknown) => {
          if (!live) return;
          setStored((x) => (x?.character === character ? x : { character, values: {} }));
          setUnread({ character, why: i18next.t(bridgeFailure(e).code === 'not_implemented' ? 'character:mods.notSupported' : 'features:character.rendererNoResponse') });
        },
      );
    return () => {
      live = false;
    };
  }, [character, reads]);

  acts.current = null;
  if (stored?.character !== character || settings.length === 0) return null;
  const value = (s: ModSettingRow) => stored.values[id]?.[s.id] ?? s.default;
  const mark = marks?.appearance === id ? marks : undefined;
  const before = prev?.appearance === id ? prev.values : {};
  const failedRead = unread?.character === character ? unread.why : null;
  const off = ro != null || failedRead != null;
  const put = (values: ModSettingValues) => setStored((x) => (x && x.character === character ? { ...x, values: { ...x.values, [id]: values } } : x));

  /** Sends the whole set with `c.values` applied; a failure puts the old values back and bars where `c.at` says. */
  const send = (c: Change) => {
    const old = stored.values[id] ?? {};
    const next = Object.fromEntries(settings.map((x) => [x.id, c.values[x.id] ?? value(x)]));
    const moved = settings.filter((x) => next[x.id] !== value(x));
    const lastPrev = before;
    setPrev({ appearance: id, values: { ...before, ...Object.fromEntries(moved.map((x) => [x.id, value(x)])) } });
    put(next);
    setMarks({ appearance: id, notes: {}, fail: null });
    setRun({ ids: moved.map((x) => x.id), what: c.what });
    sending.current = true;
    getBridge()
      .avatar.modSettings.set({ character, appearance: id, values: next })
      .then(
        (res) => {
          put(res.values);
          previewLookChanged();
          setMarks({ appearance: id, notes: Object.fromEntries(res.adjusted.map((a) => [a.id, adjusted(a.reason)])), fail: null });
          if (res.adjusted.length === 0) toast(c.done);
        },
        (e: unknown) => {
          put(old);
          setPrev({ appearance: id, values: lastPrev });
          setMarks({ appearance: id, notes: {}, fail: { ...c, text: c.fail(why(e)) } });
        },
      )
      .finally(() => {
        sending.current = false;
        setRun(null);
      });
  };
  const pick = (s: ModSettingRow, v: number) => {
    const was = value(s);
    send({
      values: { [s.id]: v },
      what: s.name,
      done: t('mods.done', { name: s.name, value: nameOf(s, v) }),
      fail: (w) => t('mods.fail', { name: s.name, reason: w, value: nameOf(s, was) }),
      at: s.id,
    });
  };
  const reset = (title: string, rows: ModSettingRow[], at: string | null) =>
    send({
      values: Object.fromEntries(rows.map((s) => [s.id, s.default])),
      what: title,
      done: t('mods.resetDone', { title }),
      fail: (w) => t('mods.resetFail', { title, reason: w }),
      at,
    });
  const flip = (s: ModSettingRow) => {
    const v = before[s.id];
    if (v !== undefined && v !== value(s) && !off) pick(s, v);
  };
  const step = (s: ModSettingRow, by: -1 | 1) => {
    const two = shownValue(s);
    // 显示 is always on the left.
    const x = two ? { value: by < 0 ? two.on : two.off } : s.values[s.values.findIndex((y) => y.value === value(s)) + by];
    if (x && x.value !== value(s) && !off) pick(s, x.value);
  };
  /** 显示 ↔ 隐藏. */
  const turn = (s: ModSettingRow) => step(s, value(s) === shownValue(s)?.on ? 1 : -1);
  acts.current = off ? null : { pick, reset, flip, step, turn, send };
  /** Runs `act` now, or after the change being applied answers. */
  const later = (act: (a: Acts) => void) => {
    if (sending.current) queue.current.push({ of: place, act });
    else if (acts.current) act(acts.current);
  };

  const groups = GROUPS.map((category) => ({ category, title: t(`mods.group.${category}`), rows: settings.filter((s) => groupOf(s) === category) })).filter((g) => g.rows.length > 0);
  const moved = (s: ModSettingRow) => value(s) !== s.default;
  const current = cur && settings.some((s) => s.id === cur) ? cur : groups[0]?.rows[0]?.id;
  const here = at && groups.some((g) => g.category === at) ? at : groups[0]?.category;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-mod-setting]');
    const s = settings.find((x) => x.id === row?.dataset.modSetting);
    if (!row || !s) return;
    const onRow = e.target === row;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const all = Array.from(root.current?.querySelectorAll<HTMLElement>('[data-mod-setting]') ?? []);
      all[all.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
    } else if (onRow && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) later((a) => a.step(s, e.key === 'ArrowLeft' ? -1 : 1));
    else if (onRow && e.key === ' ' && shownValue(s)) later((a) => a.turn(s));
    else if (onRow && e.key === 'Enter') row.querySelector<HTMLElement>('[aria-haspopup]')?.click();
    else if (e.key === 'x' || e.key === 'X') later((a) => a.flip(s));
    else return;
    e.preventDefault();
  };

  const control = (s: ModSettingRow) => {
    const two = shownValue(s);
    if (two)
      return (
        <Switch label={s.name} checked={value(s) === two.on} disabled={off} onChange={(on) => later((a) => a.pick(s, on ? two.on : two.off))} />
      );
    return (
      <Stepper
        label={s.name}
        compact={compact}
        options={s.values.map((x) => ({ value: String(x.value), label: x.name }))}
        value={String(value(s))}
        defaultValue={String(s.default)}
        disabled={off}
        onChange={(v) => {
          // An arrow is one step from what the queue leaves, not from what is on screen now.
          const by = s.values.findIndex((y) => String(y.value) === v) - s.values.findIndex((y) => y.value === value(s));
          later((a) => (by === 1 || by === -1 ? a.step(s, by) : a.pick(s, Number(v))));
        }}
      />
    );
  };

  const failBar = (where: string | null) =>
    mark?.fail && mark.fail.at === where ? (
      <div className={styles.err}>
        <span className={styles.errTag} aria-hidden="true">
          ROLLBACK
        </span>
        <span role="alert">{mark.fail.text}</span>
        <Btn size="sm" variant="ghost" icon="refresh" disabled={off} disabledReason={ro ?? failedRead ?? ''} onClick={() => mark.fail && later((a) => a.send(mark.fail!))}>
          {t('mods.retry')}
        </Btn>
      </div>
    ) : null;

  const sync = ro ?? (failedRead ? t('mods.sync.unread') : run ? t('mods.sync.applying', { what: run.what }) : mark?.fail ? t('mods.sync.failed') : t('mods.sync.ok'));
  const anyMoved = settings.some(moved);

  return (
    <div ref={root} className={styles.mods} role="group" aria-label={t('mods.label')} data-off={off || undefined} onKeyDown={onKey}>
      <div className={styles.scroll}>
        {failedRead && <ErrBar message={t('mods.readFailed', { error: failedRead })} onRetry={() => setReads((n) => n + 1)} />}
        {failBar(null)}
        <FilterChips
          label={t('mods.jump')}
          options={groups.map((g) => ({ value: g.category, label: g.title, count: g.rows.length }))}
          value={here ? [here] : []}
          onPick={(c) => {
            setAt(c);
            groupRefs.current[c]?.scrollIntoView({ block: 'start' });
          }}
        />
        {groups.map((g) => {
          const changed = g.rows.filter(moved).length;
          return (
            <div
              key={g.category}
              ref={(el) => {
                groupRefs.current[g.category] = el;
              }}
              className={styles.group}
              role="group"
              aria-label={g.title}
              data-mod-group={g.category}
            >
              <SecHead
                title={g.title}
                right={
                  <Btn size="sm" variant="ghost" icon="refresh" disabled={off || changed === 0} disabledReason={changed ? (ro ?? failedRead ?? '') : t('mods.atDefault')} onClick={() => later((a) => a.reset(g.title, g.rows, `group:${g.category}`))}>
                    {t('common:actions.resetToDefault')}
                  </Btn>
                }
              />
              {failBar(`group:${g.category}`)}
              {g.rows.map((s) => {
                const note = mark?.notes[s.id];
                const was = before[s.id];
                const busy = run?.ids.includes(s.id);
                const fail = mark?.fail?.at === s.id;
                return (
                  <div key={s.id}>
                    <div
                      className={styles.slot}
                      data-theme={theme ?? 'dark'}
                      data-mod-setting={s.id}
                      data-changed={moved(s) || undefined}
                      data-busy={busy || undefined}
                      data-fail={fail || undefined}
                      data-icon={s.icon ? '' : undefined}
                      tabIndex={s.id === current ? 0 : -1}
                      onFocus={(e) => {
                        setCur(s.id);
                        setAt(g.category);
                        if (e.target === e.currentTarget) setFocused(s.id);
                      }}
                      onBlur={(e) => e.target === e.currentTarget && setFocused(null)}
                    >
                      {s.icon && <img className={styles.icon} src={s.icon} alt="" />}
                      <SRow
                        id={`mod-${s.id}`}
                        title={s.name}
                        className={rowStyles.row}
                        desc={busy ? t('mods.applying') : note}
                        data-focused={focused === s.id || undefined}
                        data-state={busy ? 'busy' : fail ? 'fail' : undefined}
                        control={
                          <>
                            {was !== undefined && was !== value(s) && !busy && (
                              <button type="button" className={styles.flip} disabled={off} onClick={() => later((a) => a.flip(s))}>
                                <Icon name="sync" size={12} />
                                {t('mods.compare', { value: nameOf(s, was) })}
                                <kbd aria-hidden="true">X</kbd>
                              </button>
                            )}
                            {control(s)}
                          </>
                        }
                      />
                    </div>
                    {failBar(s.id)}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      <div data-mod-top="">
        <FootBar
          label={t('look.actions')}
          hint={
            <span className={head.foot}>
              <span className={head.keys}>
                <Kbd variant="bar" items={[{ keys: ['↑↓'], label: t('mods.keys.row') }, { keys: ['←→'], label: t('mods.keys.value') }, { keys: ['X'], label: t('mods.keys.compare') }]} />
              </span>
              <span className={head.sync} role="status" data-sync={ro != null || failedRead ? 'ro' : run ? 'busy' : mark?.fail ? 'fail' : 'ok'}>
                <i aria-hidden="true" />
                {sync}
              </span>
            </span>
          }
          actions={
            <Btn size="sm" variant="secondary" icon="refresh" disabled={off || !anyMoved} disabledReason={anyMoved ? (ro ?? failedRead ?? '') : t('mods.atDefault')} onClick={() => later((a) => a.reset(t('mods.allSwitches'), settings, null))}>
              {t('mods.resetAll')}
            </Btn>
          }
        />
      </div>
    </div>
  );
}
