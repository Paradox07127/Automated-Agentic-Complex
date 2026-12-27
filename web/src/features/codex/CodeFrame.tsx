import { useTranslation } from 'react-i18next';
import { Icon } from '../../ui';
import { useCopy } from '../trace/CodeBlock';
import styles from './CodeFrame.module.css';

/** Commands, code or a log in a frame of their own with a copy key, the only words of the 公告 window and a mail that can be selected. `wrap`: long lines break, for a log. */
export function CodeFrame({ code, wrap }: { code: string; wrap?: boolean }) {
  const { t } = useTranslation(['common', 'features']);
  const { copied, copy } = useCopy(code);
  const label = copied ? t('features:help.codeCopied') : t('actions.copy');
  return (
    <div className={styles.frame} data-wrap={wrap || undefined}>
      <pre data-selectable="">
        <code>{code}</code>
      </pre>
      <button type="button" aria-label={label} title={label} data-copied={copied || undefined} onClick={copy}>
        <Icon name={copied ? 'check' : 'copy'} size={14} />
      </button>
    </div>
  );
}
