import { useTranslation } from 'react-i18next';
import { IconBtn } from '../../ui';
import { useCopy } from '../trace/CodeBlock';
import styles from './Message.module.css';

/** A fenced code block of a reply, with a copy button over its top right. */
export function MessageCode({ code }: { code: string }) {
  const { t } = useTranslation('chat');
  const { copied, copy } = useCopy(code);
  return (
    <div className={styles.messageCodeBox}>
      <pre className={styles.messageCode}><code>{code}</code></pre>
      <span className={styles.messageCodeCopy}>
        <IconBtn icon={copied ? 'check' : 'copy'} size="sm" label={copied ? t('code.copied') : t('code.copy')} onClick={copy} />
      </span>
    </div>
  );
}
