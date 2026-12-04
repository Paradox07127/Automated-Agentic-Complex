import type { PickedHandle } from '../../bridge/protocol';
import type { Goal } from '../../domain';
import { usePlugins } from '../../shell/plugins';
import { Btn, Field, Fold, InfoTip, Select, TextArea } from '../../ui';
import { GameSeg } from '../../ui/game';
import styles from './CreateForm.module.css';

export type CreateKind = 'role' | 'code';

/** own.py MODES. */
export type CodeMode = 'read_only' | 'workspace_write';

export interface CreateDraft {
  kind: CreateKind;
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

export function draftFor(kind: CreateKind): CreateDraft {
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

/** What each mode lets the coding tool do (own.py MODES: Claude permission mode, Codex sandbox). */
const MODE_NOTE: Record<CodeMode, string> = {
  read_only: 'Claude Code 每次修改均须手动批准；Codex 运行于只读沙箱',
  workspace_write: 'Claude Code 自动接受修改；Codex 允许修改当前目录内文件',
};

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
  const set = (patch: Partial<CreateDraft>) => onChange({ ...draft, ...patch });
  const codeOn = usePlugins().coding_sessions;
  return (
    <div className={styles.root} data-nav-target="task-create">
      <GameSeg
        label="新建类型"
        value={draft.kind}
        onChange={(v) => set({ kind: v as CreateKind })}
        options={[{ value: 'role', label: '角色任务' }, ...(codeOn ? [{ value: 'code', label: '智能体会话' }] : [])]}
      />
      {draft.kind === 'role' && (
        <label className={styles.field}>
          <span>标题</span>
          <Field label="标题" placeholder="请输入任务标题" value={draft.title} onChange={(v) => set({ title: v })} />
        </label>
      )}
      <label className={styles.field}>
        <span>要求</span>
        <TextArea label="要求" rows={3} placeholder="请描述具体任务内容与预期完成标准" value={draft.brief} onChange={(v) => set({ brief: v })} />
      </label>
      {draft.kind === 'role' && (
        <>
          <div className={styles.field}>
            <span>关联目标</span>
            <Select
              label="关联目标"
              value={draft.goalId}
              onChange={(v) => set({ goalId: v })}
              options={[{ value: '', label: '不关联' }, ...goals.map((g) => ({ value: g.id, label: g.title }))]}
            />
          </div>
          <Fold label="验收条件" open={draft.acceptanceOpen} onToggle={(open) => set({ acceptanceOpen: open })} summary={draft.artifact.trim() || undefined}>
            <div className={styles.acc}>
              <label className={styles.field}>
                <span className={styles.label}>
                  预期产物
                  <InfoTip>相对于产物文件夹的路径，后缀 md、txt、csv 或 json。</InfoTip>
                </span>
                <Field label="预期产物" mono placeholder="例如：汇总.md" value={draft.artifact} onChange={(v) => set({ artifact: v })} />
              </label>
              <label className={styles.field}>
                <span>必须包含的章节</span>
                <Field label="必须包含的章节" value={draft.sections} onChange={(v) => set({ sections: v })} />
              </label>
              <p className={styles.note}>不填预期产物时，结果保留为待复核</p>
            </div>
          </Fold>
        </>
      )}
      {draft.kind === 'code' && (
        <>
          <div className={styles.field}>
            <span>智能体工具</span>
            <GameSeg
              label="智能体工具"
              value={draft.agent}
              onChange={(v) => set({ agent: v as CreateDraft['agent'] })}
              options={[
                { value: 'claude', label: 'Claude' },
                { value: 'codex', label: 'Codex' },
              ]}
            />
          </div>
          <div className={styles.field}>
            <span>目录</span>
            <span className={styles.line}>
              <Field label="目录" mono value={draft.cwd?.displayName ?? ''} placeholder="还没有选目录" readOnly />
              <Btn size="sm" variant="ghost" icon="folder" disabled={!canPick} disabledReason="当前运行环境不支持原生目录选择" onClick={onPickFolder}>
                选择…
              </Btn>
            </span>
          </div>
          <div className={styles.field}>
            <span>权限</span>
            <Select
              label="权限"
              value={draft.mode}
              onChange={(v) => set({ mode: v as CodeMode })}
              options={[
                { value: 'read_only', label: '只读' },
                { value: 'workspace_write', label: '允许改动目录内文件', risky: true },
              ]}
            />
            <span className={styles.note}>{MODE_NOTE[draft.mode]}</span>
          </div>
        </>
      )}
    </div>
  );
}
