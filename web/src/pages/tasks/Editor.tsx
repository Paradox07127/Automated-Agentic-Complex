// The editor in the detail column: 新建 / 编辑定时任务.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WEEKDAYS } from '../../domain/timed';
import { Btn, Field, parseTime, TextArea, TimeField, timeText } from '../../ui';
import { GameSeg, MicroLabel } from '../../ui/game';
import { daysOf, type EditDraft } from './draft';
import { Clock } from './Glyphs';
import { dayText, nextRun, spanText, toolLabel, type Choice } from './timed';
import detail from './Detail.module.css';
import styles from './Editor.module.css';

interface EditorProps {
  draft: EditDraft;
  dirty: boolean;
  onChange: (d: EditDraft) => void;
  /** Undefined while still reading; null when the read failed. */
  scopes: Choice[] | null | undefined;
  conversations: Choice[] | null | undefined;
  /** Reads the scopes and conversations again. */
  canPick: boolean;
  /** Gives her one more folder to read and picks it. */
  onAddScope: () => void;
  problem: string | null;
  now: number;
  /** The time a draft may keep: its words, and its moment in ms, null while it waits for an event. */
  kept: { label: string; at: number | null } | null;
}

function Row({ label, note, top, children }: { label: string; note?: string; top?: boolean; children: ReactNode }) {
  return (
    <div className={styles.fr} data-top={top || undefined}>
      <span className={styles.lbl}>
        {label}
        {note && <small>{note}</small>}
      </span>
      <div className={styles.ctl}>{children}</div>
    </div>
  );
}

function Pick({ label, value, options, onChange, missing }: { label: string; value: string | null; options: Choice[] | null | undefined; onChange: (v: string | null) => void; missing: string }) {
  const { t } = useTranslation('tasks');
  if (options === null) return <span className={styles.err}>{t('editor.unread')}</span>;
  return (
    <span className={styles.dd}>
      <select aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        {options == null && value != null && <option value={value}>{t('editor.loading')}</option>}
        <option value="">{missing}</option>
        {value != null && options && !options.some((o) => o.id === value) && <option value={value}>{t('editor.gone')}</option>}
        {options?.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </span>
  );
}

export function Editor({ draft: d, dirty, onChange, scopes, conversations, canPick, onAddScope, problem, now, kept }: EditorProps) {
  const { t } = useTranslation(['tasks', 'settings']);
  const set = (patch: Partial<EditDraft>) => onChange({ ...d, ...patch });
  const title = d.id ? t('editor.title.edit') : t('editor.title.new');
  const next = d.trig === 'kept' ? (kept?.at ?? null) : nextRun(d.at, daysOf(d), now);
  const toggleDay = (w: number) => {
    if (d.trig === 'weekly') return set({ weekday: w });
    const has = d.weekdays.includes(w);
    if (has && d.weekdays.length === 1) return;
    set({ weekdays: has ? d.weekdays.filter((x) => x !== w) : [...d.weekdays, w].sort((a, b) => a - b) });
  };
  const tool = toolLabel(d.target);
  const project = d.project.trim();
  return (
    <>
      <div className={detail.head}>
        <div className={styles.kind}>
          <i aria-hidden="true" />
          <MicroLabel>{d.id ? t('editor.micro.edit') : t('editor.micro.new')}</MicroLabel>
        </div>
        <div className={detail.trow}>
          <h2>{title}</h2>
        </div>
        <div className={styles.meta}>
          <span>{t('editor.meta.repeat')}</span>
        </div>
        <div className={styles.sep} />
      </div>
      <div className={detail.scroll}>
        <div className={styles.form} role="form" aria-label={title} data-unsaved={dirty || undefined}>
          <Row label={t('form.title')}>
            <Field label={t('form.title')} autoFocus={!d.id} value={d.title} placeholder={t('editor.titleExample')} onChange={(v) => set({ title: v })} />
          </Row>
          <Row label={t('editor.instruction')} note={t('editor.instructionNote')} top>
            <TextArea label={t('editor.instruction')} rows={3} value={d.brief} placeholder={t('editor.instructionPlaceholder')} onChange={(v) => set({ brief: v })} />
          </Row>
          <Row label={t('editor.trigger')}>
            <GameSeg
              width="auto"
              label={t('editor.trigger')}
              value={d.trig}
              options={[...(kept ? [{ value: 'kept', label: kept.label }] : []), { value: 'daily', label: t('editor.trig.daily') }, { value: 'weekly', label: t('editor.trig.weekly') }, { value: 'session_done', label: t('editor.trig.session_done') }]}
              onChange={(v) => set({ trig: v as EditDraft['trig'] })}
            />
          </Row>
          {(d.trig === 'daily' || d.trig === 'weekly') && (
            <Row label={t('editor.time')}>
              <TimeField label={t('editor.time')} value={parseTime(d.at)} onChange={(m) => set({ at: timeText(m) })} onInput={(m) => set({ at: timeText(m) })} />
              <span className={styles.days} role="group" aria-label={d.trig === 'daily' ? t('editor.days.daily') : t('editor.days.weekly')}>
                {WEEKDAYS.map((w) => {
                  const on = d.trig === 'daily' ? d.weekdays.includes(w.day) : d.weekday === w.day;
                  return (
                    <Btn key={w.day} size="sm" variant={on ? 'ghost' : 'secondary'} label={t('editor.weekday', { day: w.label })} pressed={on} onClick={() => toggleDay(w.day)}>
                      {w.label}
                    </Btn>
                  );
                })}
              </span>
            </Row>
          )}
          {d.trig === 'session_done' && (
            <Row label={t('editor.triggerTool')} note={t('editor.trig.session_done_hint')}>
              <GameSeg width="auto" label={t('editor.triggerTool')} value={d.target ?? 'all'} options={[{ value: 'all', label: t('editor.anyTool') }, { value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} onChange={(v) => set({ target: v === 'all' ? null : (v as 'claude' | 'codex') })} />
              <span className={styles.project}>
                <Field label={t('editor.project')} value={d.project} placeholder={t('editor.projectPlaceholder')} onChange={(v) => set({ project: v })} />
              </span>
            </Row>
          )}
          <Row label={t('editor.scope')} note={t('editor.scopeNote.repeat')}>
            <Pick label={t('editor.scope')} value={d.scopeId} options={scopes} missing={t('editor.noScope')} onChange={(v) => set({ scopeId: v })} />
            <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason={t('create.noPicker')} onClick={onAddScope}>
              {t('settings:scope.add')}
            </Btn>
          </Row>
          <Row label={t('editor.conv')}>
            <Pick label={t('editor.conv')} value={d.conversationId} options={conversations} missing={t('editor.noConv')} onChange={(v) => set({ conversationId: v })} />
          </Row>
        </div>
        <div className={styles.preview}>
          <Clock size={18} />
          <b>{next != null ? t('editor.next.at', { when: dayText(next, now), left: spanText(next - now) }) : d.trig === 'kept' ? kept?.label : project ? t('editor.next.sessionIn', { tool, project }) : t('editor.next.session', { tool })}</b>
        </div>
        {problem && (
          <p className={styles.err} role="status">
            {problem}
          </p>
        )}
      </div>
    </>
  );
}
