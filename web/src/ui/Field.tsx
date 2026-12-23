import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import { useCompact } from './compact';
import { Slot, useFieldNote } from './fieldParts';
import { useControlled } from './useControlled';
import styles from './Field.module.css';

/** 单行输入：白胶囊，高 32（sm 24），聚焦 2 px 焦点环；禁用时虚线框，框下写原因；出错时红框，框下写错在哪。 */
export interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size' | 'prefix' | 'value' | 'className' | 'style' | 'aria-label'> {
  /** 读屏名称 */
  label: string;
  /** 当前文字；不给时由 defaultValue 起头、不受控 */
  value?: string;
  /** 文字变化 */
  onChange?: (value: string) => void;
  /** 高 32 / 24，默认 md（SRowCompactScope 里默认 sm）；inline：设置行里与 27 高的键同高，字同 md */
  size?: 'md' | 'sm' | 'inline';
  /** 禁用时框下写的原因 */
  disabledReason?: string;
  /** 值不对：红框，aria-invalid */
  invalid?: boolean;
  /** invalid 时框下写的错误文字 */
  error?: string;
  /** 框内文字前（图标、单位、协议名） */
  prefix?: ReactNode;
  /** 框内文字后（单位、清除钮、小按钮） */
  suffix?: ReactNode;
  /** 等宽字（地址、路径、令牌、模型名） */
  mono?: boolean;
  /** capsule：游戏的输入胶囊，高 30（sm 27）、无描边、浅底、正下方的影；默认带细边的白框 */
  look?: 'capsule';
  /** 输入框引用 */
  inputRef?: Ref<HTMLInputElement>;
}

export function Field({ label, value, onChange, size: asked, disabled, disabledReason, invalid, error, prefix, suffix, mono, look, inputRef, ...rest }: FieldProps) {
  const compact = useCompact();
  const size = asked ?? (compact ? 'sm' : 'md');
  const { aria, note } = useFieldNote({ disabled, disabledReason, invalid, error });
  const [text, setText] = useControlled(value ?? '', onChange);
  const capsule = look === 'capsule' || undefined;
  return (
    <span className={styles.field} data-stub="Field" data-size={size} data-look={look} data-invalid={invalid || undefined} data-disabled={disabled || undefined} data-mono={mono || undefined}>
      <span className={styles.box} data-depth={capsule && ''}>
        <Slot>{prefix}</Slot>
        <input
          {...rest}
          ref={inputRef}
          className={styles.input}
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
