// The editor in the detail column: 派发任务 (role task or coding session, now or on a schedule), 新建 / 编辑定时任务.
import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { WEEKDAYS } from '../../domain/schedules';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, Field, Fold, parseTime, TextArea, TimeField, timeText } from '../../ui';
import { GameSeg, MicroLabel } from '../../ui/game';
import { triggerOf, type EditDraft } from './draft';
import { Clock } from './Glyphs';
import { dayText, nextRun, spanText, toolLabel, type Choice } from './schedules';
import detail from './Detail.module.css';
import styles from './Editor.module.css';

interface EditorProps {
  draft: EditDraft;
  onChange: (d: EditDraft) => void;
  /** The role's name in 交给谁. */
  who: string;
  /** Undefined while still reading; null when the read failed. */
  scopes: Choice[] | null | undefined;
  conversations: Choice[] | null | undefined;
  /** Reads the scopes and conversations again. */
  onRetry: () => void;
  canPick: boolean;
  onPickFolder: () => void;
  /** Gives her one more folder to read and picks it. */
  onAddScope: () => void;
  problem: string | null;
  now: number;
  /** What a new role task can count toward; undefined while still reading. */
  goals?: Choice[] | undefined;
}

function Row({ label, note, top, ref, children }: { label: string; note?: string; top?: boolean; ref?: Ref<HTMLDivElement>; children: ReactNode }) {
  return (
    <div ref={ref} className={styles.fr} data-top={top || undefined}>
      <span className={styles.lbl}>
        {label}
        {note && <small>{note}</small>}
      </span>
      <div className={styles.ctl}>{children}</div>
    </div>
  );
}

function Pick({ label, value, options, onChange, missing, onRetry }: { label: string; value: string | null; options: Choice[] | null | undefined; onChange: (v: string | null) => void; missing: string; onRetry: () => void }) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  if (options === null)
    return (
      <>
        <span className={styles.err}>{t('editor.unread')}</span>
        <Btn size="sm" variant="ghost" onClick={onRetry}>
          {t('common:actions.retry')}
        </Btn>
      </>
    );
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

export function Editor({ draft: d, onChange, who, scopes, conversations, onRetry, canPick, onPickFolder, onAddScope, problem, now, goals }: EditorProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell', 'settings']);
  const set = (patch: Partial<EditDraft>) => onChange({ ...d, ...patch });
  const codeOn = usePlugins().coding_sessions;
  const executor = useRef<HTMLDivElement>(null);
  /** 执行方式 as it was before a look at 智能体会话, which only runs now. */
  const roleWhen = useRef(d.when);
  useEffect(() => executor.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true }), []);
  const repeat = d.when === 'repeat';
  const role = d.type === 'role';
  const title = d.scheduleId ? t('editor.title.edit') : repeat ? t('editor.title.new') : t('common:actions.assignTask');
  const next = repeat ? nextRun(triggerOf(d), now) : null;
  const pickExecutor = (type: EditDraft['type']) => {
    if (type === d.type) return;
    if (type === 'code') roleWhen.current = d.when;
    set({ type, when: type === 'code' ? 'now' : roleWhen.current });
  };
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
          <MicroLabel>{d.scheduleId ? t('editor.micro.edit') : repeat ? t('editor.micro.new') : t('editor.micro.dispatch')}</MicroLabel>
        </div>
        <div className={detail.trow}>
          <h2>{title}</h2>
        </div>
        <div className={styles.meta}>
          <span>{repeat ? t('editor.meta.repeat') : t('editor.meta.now')}</span>
        </div>
        <div className={styles.sep} />
      </div>
      <div className={detail.scroll}>
        <div className={styles.form} role="form" aria-label={title} data-nav-target="task-create">
          {!d.scheduleId && (
            <Row ref={executor} label={t('editor.executor')}>
              <GameSeg width="auto" label={t('editor.executor')} value={d.type} options={[{ value: 'role', label: t('editor.roleOption', { who }) }, { value: 'code', label: t('rows.codeSession'), ...(codeOn ? {} : { disabled: true, title: offReason('coding_sessions') }) }]} onChange={(v) => pickExecutor(v as EditDraft['type'])} />
            </Row>
          )}
          {role && !d.scheduleId && (
            <Row label={t('editor.how')}>
              <GameSeg width="auto" label={t('editor.how')} value={d.when} options={[{ value: 'now', label: t('editor.now') }, { value: 'repeat', label: t('editor.repeat') }]} onChange={(v) => set({ when: v as EditDraft['when'] })} />
            </Row>
          )}
          {role && (
            <Row label={t('form.title')}>
              <Field label={t('form.title')} value={d.title} placeholder={repeat ? t('editor.titleExample') : t('form.titlePlaceholder')} onChange={(v) => set({ title: v })} />
            </Row>
          )}
          <Row label={repeat ? t('editor.instruction') : t('editor.requirement')} note={repeat ? t('editor.instructionNote') : t('editor.requirementNote')} top>
            <TextArea label={repeat ? t('editor.instruction') : t('editor.requirement')} rows={3} value={d.brief} placeholder={repeat ? t('editor.instructionPlaceholder') : t('form.briefPlaceholder')} onChange={(v) => set({ brief: v })} />
          </Row>
          {!role && (
            <>
              <Row label={t('form.agentTool')}>
                <GameSeg width="auto" label={t('form.agentTool')} value={d.agent} options={[{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} onChange={(v) => set({ agent: v as EditDraft['agent'] })} />
              </Row>
              <Row label={t('form.dir')}>
                <span className={styles.dir}>
                  <Field label={t('form.dir')} mono readOnly value={d.cwd?.displayName ?? ''} placeholder={t('editor.dirPlaceholder')} />
                </span>
                <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason={t('create.noPicker')} onClick={onPickFolder}>
                  {t('form.pick')}
                </Btn>
              </Row>
              <Row label={t('form.mode')} note={t(`form.modeNote.${d.mode}`)}>
                <span className={styles.dd}>
                  <select aria-label={t('form.mode')} value={d.mode} onChange={(e) => set({ mode: e.target.value as EditDraft['mode'] })}>
                    <option value="read_only">{t('form.readOnly')}</option>
                    <option value="workspace_write">{t('form.workspaceWrite')}</option>
                  </select>
                </span>
              </Row>
            </>
          )}
          {repeat && (
            <Row label={t('editor.trigger')}>
              <GameSeg
                width="auto"
                label={t('editor.trigger')}
                value={d.trig}
                options={[{ value: 'daily', label: t('editor.trig.daily') }, { value: 'weekly', label: t('editor.trig.weekly') }, { value: 'session_done', label: t('editor.trig.session_done') }]}
                onChange={(v) => set({ trig: v as EditDraft['trig'] })}
              />
            </Row>
          )}
          {repeat && d.trig !== 'session_done' && (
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
          {repeat && d.trig === 'session_done' && (
            <Row label={t('editor.triggerTool')} note={t('editor.trig.session_done_hint')}>
              <GameSeg width="auto" label={t('editor.triggerTool')} value={d.target ?? 'all'} options={[{ value: 'all', label: t('editor.anyTool') }, { value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} onChange={(v) => set({ target: v === 'all' ? null : (v as 'claude' | 'codex') })} />
              <span className={styles.project}>
                <Field label={t('editor.project')} value={d.project} placeholder={t('editor.projectPlaceholder')} onChange={(v) => set({ project: v })} />
              </span>
            </Row>
          )}
          {role && (
            <Row label={t('editor.scope')} note={repeat ? t('editor.scopeNote.repeat') : t('editor.scopeNote.now')}>
              <Pick label={t('editor.scope')} value={d.scopeId} options={scopes} missing={t('editor.noScope')} onChange={(v) => set({ scopeId: v })} onRetry={onRetry} />
              <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason={t('create.noPicker')} onClick={onAddScope}>
                {t('settings:scope.add')}
              </Btn>
            </Row>
          )}
          {role && !repeat && !d.scheduleId && (
            <Row label={t('editor.goal')}>
              <Pick label={t('editor.goal')} value={d.goalId} options={goals} missing={t('editor.noGoal')} onChange={(v) => set({ goalId: v })} onRetry={onRetry} />
            </Row>
          )}
          {repeat && (
            <Row label={t('editor.conv')}>
              <Pick label={t('editor.conv')} value={d.conversationId} options={conversations} missing={t('editor.noConv')} onChange={(v) => set({ conversationId: v })} onRetry={onRetry} />
            </Row>
          )}
          {role && !repeat && (
            <Fold label={t('form.acceptance')} summary={d.artifact.trim() || undefined}>
              <div className={styles.form}>
                <Row label={t('form.artifact')} note={t('editor.artifactNote')}>
                  <Field label={t('form.artifact')} mono value={d.artifact} placeholder={t('form.artifactPlaceholder')} onChange={(v) => set({ artifact: v })} />
                </Row>
                <Row label={t('form.sections')}>
                  <Field label={t('form.sections')} value={d.sections} placeholder={t('editor.sectionsPlaceholder')} onChange={(v) => set({ sections: v })} />
                </Row>
              </div>
            </Fold>
          )}
        </div>
        {repeat && (
          <div className={styles.preview}>
            <Clock size={18} />
            <b>{next != null ? t('editor.next.at', { when: dayText(next, now), left: spanText(next - now) }) : project ? t('editor.next.sessionIn', { tool, project }) : t('editor.next.session', { tool })}</b>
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
