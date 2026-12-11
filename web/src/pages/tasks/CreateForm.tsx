import { useTranslation } from 'react-i18next';
import type { PickedHandle } from '../../bridge/protocol';
import type { Goal } from '../../domain';
import { usePlugins } from '../../shell/plugins';
import { offReason } from '../../shell/switches';
import { Btn, Field, Fold, InfoTip, Select, TextArea } from '../../ui';
import { GameSeg } from '../../ui/game';
import styles from './CreateForm.module.css';

export type DispatchKind = 'role' | 'code';

/** own.py MODES. */
export type CodeMode = 'read_only' | 'workspace_write';

export interface CreateDraft {
  kind: DispatchKind;
  title: string;
  brief: string;
  goalId: string;
  acceptanceOpen: boolean;
  /** Relative path of the expected artifact. */
  artifact: string;
  sections: string;
  agent: 'claude' | 'codex';
  /** Folder handle from the native picker; the bridge turns it into the path. */
  cwd: PickedHandle | null;
  mode: CodeMode;
  /** Scope a role task may read (`scope_id`); null leaves agentd's default. */
  scopeId: string | null;
}

export function draftFor(kind: DispatchKind): CreateDraft {
  return {
    kind,
    title: '',
    brief: '',
    goalId: '',
    acceptanceOpen: false,
    artifact: '',
    sections: '',
    agent: 'claude',
    cwd: null,
    mode: 'read_only',
    scopeId: null,
  };
}

export interface CreateFormProps {
  draft: CreateDraft;
  onChange: (d: CreateDraft) => void;
  goals: Goal[];
  /** Bridge has `nativeFilePicker`. */
  canPick: boolean;
  onPickFolder: () => void;
}

/** 新建：类型由菜单项预选；角色任务写标题、要求和验收条件，智能体任务选工具、目录和权限。 */
export function CreateForm({ draft, onChange, goals, canPick, onPickFolder }: CreateFormProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const set = (patch: Partial<CreateDraft>) => onChange({ ...draft, ...patch });
  const codeOn = usePlugins().coding_sessions;
  return (
    <div className={styles.root} data-nav-target="task-create">
      <GameSeg
        label={t('createForm.kind')}
        value={draft.kind}
        onChange={(v) => set({ kind: v as DispatchKind })}
        options={[{ value: 'role', label: t('rows.roleTask') }, { value: 'code', label: t('rows.codeSession'), ...(codeOn ? {} : { disabled: true, title: offReason('coding_sessions') }) }]}
      />
      {draft.kind === 'role' && (
        <label className={styles.field}>
          <span>{t('form.title')}</span>
          <Field label={t('form.title')} placeholder={t('form.titlePlaceholder')} value={draft.title} onChange={(v) => set({ title: v })} />
        </label>
      )}
      <label className={styles.field}>
        <span>{t('createForm.brief')}</span>
        <TextArea label={t('createForm.brief')} rows={3} placeholder={t('form.briefPlaceholder')} value={draft.brief} onChange={(v) => set({ brief: v })} />
      </label>
      {draft.kind === 'role' && (
        <>
          <div className={styles.field}>
            <span>{t('createForm.goal')}</span>
            <Select
              label={t('createForm.goal')}
              value={draft.goalId}
              onChange={(v) => set({ goalId: v })}
              options={[{ value: '', label: t('createForm.noGoal') }, ...goals.map((g) => ({ value: g.id, label: g.title }))]}
            />
          </div>
          <Fold label={t('form.acceptance')} open={draft.acceptanceOpen} onToggle={(open) => set({ acceptanceOpen: open })} summary={draft.artifact.trim() || undefined}>
            <div className={styles.acc}>
              <label className={styles.field}>
                <span className={styles.label}>
                  {t('form.artifact')}
                  <InfoTip>{t('createForm.artifactTip')}</InfoTip>
                </span>
                <Field label={t('form.artifact')} mono placeholder={t('form.artifactPlaceholder')} value={draft.artifact} onChange={(v) => set({ artifact: v })} />
              </label>
              <label className={styles.field}>
                <span>{t('form.sections')}</span>
                <Field label={t('form.sections')} value={draft.sections} onChange={(v) => set({ sections: v })} />
              </label>
              <p className={styles.note}>{t('createForm.noArtifactNote')}</p>
            </div>
          </Fold>
        </>
      )}
      {draft.kind === 'code' && (
        <>
          <div className={styles.field}>
            <span>{t('form.agentTool')}</span>
            <GameSeg
              label={t('form.agentTool')}
              value={draft.agent}
              onChange={(v) => set({ agent: v as CreateDraft['agent'] })}
              options={[
                { value: 'claude', label: 'Claude' },
                { value: 'codex', label: 'Codex' },
              ]}
            />
          </div>
          <div className={styles.field}>
            <span>{t('form.dir')}</span>
            <span className={styles.line}>
              <Field label={t('form.dir')} mono value={draft.cwd?.displayName ?? ''} placeholder={t('createForm.dirPlaceholder')} readOnly />
              <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason={t('createForm.noPicker')} onClick={onPickFolder}>
                {t('form.pick')}
              </Btn>
            </span>
          </div>
          <div className={styles.field}>
            <span>{t('form.mode')}</span>
            <Select
              label={t('form.mode')}
              value={draft.mode}
              onChange={(v) => set({ mode: v as CodeMode })}
              options={[
                { value: 'read_only', label: t('form.readOnly') },
                { value: 'workspace_write', label: t('form.workspaceWrite'), risky: true },
              ]}
            />
            <span className={styles.note}>{t(`form.modeNote.${draft.mode}`)}</span>
          </div>
        </>
      )}
    </div>
  );
}
