import type { CSSProperties, ReactNode, Ref, TextareaHTMLAttributes } from 'react';
import { Slot, useFieldNote } from './fieldParts';
import { useControlled } from './useControlled';
import styles from './Field.module.css';

/** 多行输入：和 Field 同一个白框，圆角 16（sm 12）；autoGrow 从一行起随内容长高，到 maxRows 行后滚动。 */
export interface TextAreaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'prefix' | 'value' | 'className' | 'style' | 'aria-label'> {
  /** 读屏名称 */
  label: string;
  /** 当前文字；不给时由 defaultValue 起头、不受控 */
  value?: string;
  /** 文字变化 */
  onChange?: (value: string) => void;
  /** 字号和留白，默认 md */
  size?: 'md' | 'sm';
  /** 固定行数，默认 3；autoGrow 时不用 */
  rows?: number;
  /** 从一行起随内容长高（对话输入框） */
  autoGrow?: boolean;
  /** autoGrow 时最多长到几行，默认 5 */
  maxRows?: number;
  /** 禁用时框下写的原因 */
  disabledReason?: string;
  /** 值不对：红框，aria-invalid */
  invalid?: boolean;
  /** invalid 时框下写的错误文字 */
  error?: string;
  /** 框内文字前，贴底对齐 */
  prefix?: ReactNode;
  /** 框内文字后，贴底对齐 */
  suffix?: ReactNode;
  /** 等宽字 */
  mono?: boolean;
  /** 桌面浮层上（快速输入）：HUD 场底、四角小点、方角无框，大一号字，不能拖高 */
  hud?: boolean;
  /** capsule：和 Field、SearchField 同一颗白胶囊（无描边、浅底、正下方的影），一行时两端全圆；默认带细边的白框 */
  look?: 'default' | 'capsule';
  /** 文本框引用 */
  textareaRef?: Ref<HTMLTextAreaElement>;
}

export function TextArea({ label, value, onChange, size = 'md', rows = 3, autoGrow, maxRows = 5, disabled, disabledReason, invalid, error, prefix, suffix, mono, hud, look, textareaRef, ...rest }: TextAreaProps) {
  const { aria, note } = useFieldNote({ disabled, disabledReason, invalid, error });
  const [text, setText] = useControlled(value ?? '', onChange);
  const capsule = look === 'capsule' || undefined;
  return (
    <span
      className={styles.field}
      data-stub="TextArea"
      data-multi=""
      data-size={size}
      data-autogrow={autoGrow || undefined}
      data-invalid={invalid || undefined}
      data-disabled={disabled || undefined}
      data-mono={mono || undefined}
      data-hud={hud || undefined}
      data-look={look}
      style={autoGrow ? ({ '--max-rows': String(maxRows) } as CSSProperties) : undefined}
    >
      <span className={styles.box} data-depth={capsule && ''}>
        <Slot>{prefix}</Slot>
        <textarea
          {...rest}
          ref={textareaRef}
          className={styles.input}
          rows={autoGrow ? 1 : rows}
          value={value === undefined ? undefined : text}
          disabled={disabled}
          aria-label={label}
          {...aria}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <Slot>{suffix}</Slot>
      </span>
      {note}
    </span>
  );
}
