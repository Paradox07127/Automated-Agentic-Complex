import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DropItem, SayRequest } from '../../../../bridge';
import { ellipsize } from '../../../../domain';
import { Btn, Chips, IconBtn } from '../../../../ui';
import { ACTIONS, dropOverflows, REMIND_AT, selectionSay, type Attachment, type RemindAt, type SelectionAction } from './selection';
import styles from './Attached.module.css';

interface AttachedProps {
  attachment: Attachment;
  /** What is typed in the box, which the drop goes after. */
  typed: string;
  sending: boolean;
  /** ✕: 快速输入 goes on without it. */
  onDrop: (() => void) | undefined;
  /** A picked action's request. */
  onSend: (r: SayRequest) => void;
}

/** What 快速输入 opened with: a selection with its actions, a drop scope, a window, or why nothing was read. */
export function Attached({ attachment: a, typed, sending, onDrop, onSend }: AttachedProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'shell']);
  const [reminding, setReminding] = useState(false);
  /** The chip whose request went out last. */
  const [picked, setPicked] = useState<string | null>(null);
  const go = (chip: string, r: SayRequest) => {
    if (sending) return;
    setPicked(chip);
    onSend(r);
  };

  if (a.kind === 'selectionRefused') return <p className={styles.line}>{a.message}</p>;
  if (a.kind === 'scope') {
    const types = [
      ...new Set(
        (a.items ?? [])
          .filter((i): i is Extract<DropItem, { kind: 'file' }> => i.kind === 'file' && (!a.scopeId || (a.unsupported ?? []).includes(i.path)))
          .map(({ name }) => {
            const dot = name.lastIndexOf('.');
            return dot >= 0 ? name.slice(dot).toLowerCase() : name;
          }),
      ),
    ];
    const unreadable = types.length > 0 ? t('quickInput.unreadable', { types: types.join(t('shell:listSep')) }) : null;
    const words = (a.items ?? []).filter((i) => i.kind !== 'file').map((i) => (i.kind === 'url' ? i.url : i.text));
    return (
      <div className={styles.att}>
        <div className={styles.meta}>
          <span>{a.files > 0 ? t('quickInput.readable', { count: a.files }) : (unreadable ?? t('quickInput.attached', { count: words.length }))}</span>
          <IconBtn icon="close" size="sm" label={t('quickInput.removeAttachment')} onClick={onDrop} />
        </div>
        {a.files > 0 && unreadable && <p className={styles.line}>{unreadable}</p>}
        {dropOverflows(typed, a) && <p className={styles.line}>{t('quickInput.overflow')}</p>}
        {words.length > 0 && (
          <pre className={styles.text} data-attachment-text="">
            {words.join('\n')}
          </pre>
        )}
      </div>
    );
  }
  if (a.kind === 'window') {
    const title = ellipsize(a.title ?? '', 40);
    const shown = [a.app, title].filter(Boolean).join(' — ');
    return (
      <div className={styles.att}>
        <div className={styles.meta}>
          <span>{shown ? t('quickInput.readWindow', { window: shown }) : t('quickInput.readWindowBare')}</span>
          <IconBtn icon="close" size="sm" label={t('quickInput.skipWindow')} onClick={onDrop} />
        </div>
      </div>
    );
  }

  const meta = [t(`quickInput.source.${a.source}`), a.app, t('quickInput.chars', { count: [...a.text].length }), a.truncated && t('quickInput.truncated')].filter(Boolean).join(' │ ');
  return (
    <div className={styles.att}>
      <div className={styles.meta}>
        <span>{meta}</span>
        <IconBtn icon="close" size="sm" label={t('quickInput.skipText')} onClick={onDrop} />
      </div>
      <pre className={styles.text} data-attachment-text="">
        {a.text}
      </pre>
      <div className={styles.chips}>
        {reminding ? (
          <>
            <Chips
              label={t('quickInput.remindWhen')}
              options={REMIND_AT.map((id) => ({ value: id, label: t(`quickInput.remindAt.${id}`) }))}
              value={sending ? picked : null}
              onPick={(v) => go(v, selectionSay('remind', a.text, a.app, v as RemindAt))}
            />
            <Btn variant="text" size="sm" disabled={sending} disabledReason={t('quickInput.sending')} onClick={() => setReminding(false)}>
              {t('common:actions.back')}
            </Btn>
          </>
        ) : (
          <Chips
            label={t('quickInput.withText')}
            options={ACTIONS.map((value) => ({ value, label: t(`quickInput.action.${value}`) }))}
            value={sending ? picked : null}
            onPick={(v) => (v === 'remind' ? !sending && setReminding(true) : go(v, selectionSay(v as SelectionAction, a.text, a.app)))}
          />
        )}
      </div>
    </div>
  );
}
