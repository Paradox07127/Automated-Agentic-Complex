// The editor in the detail column: 新建 / 编辑 a reminder or a scheduled task.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WEEKDAYS } from '../../domain/timed';
import { Btn, Field, parseTime, TextArea, TimeField, timeText } from '../../ui';
import { GameSeg, MicroLabel } from '../../ui/game';
import { nextDate, onceAt, type EditDraft } from './draft';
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
  /** Whether she may do work; without it an entry only reminds. */
  canWork: boolean;
  now: number;
  /** The words of the event a draft may keep. */
  kept: string | null;
}

// jscpd:ignore-start: a form row; the kit's readout only happens to nest the same way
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
// jscpd:ignore-end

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

export function Editor({ draft: d, dirty, onChange, scopes, conversations, canPick, onAddScope, problem, canWork, now, kept }: EditorProps) {
  const { t } = useTranslation(['tasks', 'settings']);
  const set = (patch: Partial<EditDraft>) => onChange({ ...d, ...patch });
  const work = d.does === 'work';
  const title = t(`editor.title.${d.id ? 'edit' : 'new'}${work ? '' : 'Reminder'}`);
  const next = d.trig === 'days' ? nextRun(d.at, d.weekdays, now) : d.trig === 'once' && onceAt(d) > now ? onceAt(d) : null;
  const toggleDay = (w: number) => {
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
        {work && (
          <div className={styles.meta}>
            <span>{t('editor.meta.repeat')}</span>
          </div>
        )}
        <div className={styles.sep} />
      </div>
      <div className={detail.scroll}>
        <div className={styles.form} role="form" aria-label={title} data-unsaved={dirty || undefined}>
          {canWork && (
            <Row label={t('editor.does')}>
              <GameSeg width="auto" label={t('editor.does')} value={d.does} options={[{ value: 'tell', label: t('editor.tell') }, { value: 'work', label: t('editor.work') }]} onChange={(v) => set({ does: v as EditDraft['does'], ...(v === 'tell' && !d.id && { trig: 'once', date: d.date || nextDate(d.at, now) }) })} />
            </Row>
          )}
          <Row label={t('form.title')}>
            <Field label={t('form.title')} autoFocus={!d.id} value={d.title} placeholder={t(work ? 'editor.titleExample' : 'editor.reminderExample')} onChange={(v) => set({ title: v })} />
          </Row>
          {work && (
            <Row label={t('editor.instruction')} note={t('editor.instructionNote')} top>
              <TextArea label={t('editor.instruction')} rows={3} value={d.brief} placeholder={t('editor.instructionPlaceholder')} onChange={(v) => set({ brief: v })} />
            </Row>
          )}
          <Row label={t('editor.trigger')}>
            <GameSeg
              width="auto"
              label={t('editor.trigger')}
              value={d.trig}
              options={[...(kept ? [{ value: 'kept', label: kept }] : []), { value: 'once', label: t('editor.trig.once') }, { value: 'days', label: t('editor.trig.days') }, { value: 'session_done', label: t('editor.trig.session_done') }]}
              onChange={(v) => set({ trig: v as EditDraft['trig'], date: d.date || nextDate(d.at, now) })}
            />
          </Row>
          {(d.trig === 'once' || d.trig === 'days') && (
            <Row label={t('editor.time')}>
              {d.trig === 'once' && <input type="date" className={styles.date} aria-label={t('editor.date')} value={d.date} onChange={(e) => set({ date: e.target.value })} />}
              <TimeField label={t('editor.time')} value={parseTime(d.at)} onChange={(m) => set({ at: timeText(m) })} onInput={(m) => set({ at: timeText(m) })} />
              {d.trig === 'days' && (
                <span className={styles.days} role="group" aria-label={t('editor.days')}>
                  {WEEKDAYS.map((w) => {
                    const on = d.weekdays.includes(w.day);
                    return (
                      <Btn key={w.day} size="sm" variant={on ? 'ghost' : 'secondary'} label={t('editor.weekday', { day: w.label })} pressed={on} onClick={() => toggleDay(w.day)}>
                        {w.label}
                      </Btn>
                    );
                  })}
                </span>
              )}
            </Row>
          )}
          {d.trig === 'session_done' && (
            <Row label={t('editor.triggerTool')} note={work ? t('editor.trig.session_done_hint') : undefined}>
              <GameSeg width="auto" label={t('editor.triggerTool')} value={d.target ?? 'all'} options={[{ value: 'all', label: t('editor.anyTool') }, { value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} onChange={(v) => set({ target: v === 'all' ? null : (v as 'claude' | 'codex') })} />
              <span className={styles.project}>
                <Field label={t('editor.project')} value={d.project} placeholder={t('editor.projectPlaceholder')} onChange={(v) => set({ project: v })} />
              </span>
            </Row>
          )}
          {work && (
            <>
              <Row label={t('editor.scope')} note={t('editor.scopeNote.repeat')}>
                <Pick label={t('editor.scope')} value={d.scopeId} options={scopes} missing={t('editor.noScope')} onChange={(v) => set({ scopeId: v })} />
                <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason={t('create.noPicker')} onClick={onAddScope}>
                  {t('settings:scope.add')}
                </Btn>
              </Row>
              <Row label={t('editor.conv')}>
                <Pick label={t('editor.conv')} value={d.conversationId} options={conversations} missing={t('editor.noConv')} onChange={(v) => set({ conversationId: v })} />
              </Row>
            </>
          )}
        </div>
        {(d.trig !== 'once' || next !== null) && (
          <div className={styles.preview}>
            <Clock size={18} />
            <b>{next !== null ? t('editor.next.at', { when: dayText(next, now), left: spanText(next - now) }) : d.trig === 'kept' ? kept : project ? t('editor.next.sessionIn', { tool, project }) : t('editor.next.session', { tool })}</b>
          </div>
        )}
        {problem && (
          <p className={styles.err} role="status">
            {problem}
          </p>
        )}
      </div>
    </>
  );
}
