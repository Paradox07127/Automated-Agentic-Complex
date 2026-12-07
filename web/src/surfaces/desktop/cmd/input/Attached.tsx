import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SayRequest } from '../../../../bridge';
import { ellipsize } from '../../../../domain';
import { Btn, FilterChips, IconBtn } from '../../../../ui';
import { ACTIONS, dropOverflows, REMIND_AT, selectionSay, type Attachment, type RemindAt, type SelectionAction } from './selection';
import styles from './Attached.module.css';

export interface AttachedProps {
  attachment: Attachment;
  /** What is typed in the box, which the drop goes after. */
  typed?: string;
  sending: boolean;
  /** ✕: 快速输入 goes on without it. */
  onDrop: () => void;
  /** A picked action's request, exactly as previewed. */
  onSend: (r: SayRequest) => void;
}

/** What 快速输入 opened with: a selection with its six actions, a drop scope, a window, or why nothing was read. */
export function Attached({ attachment: a, typed, sending, onDrop, onSend }: AttachedProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [action, setAction] = useState<SelectionAction | null>(null);
  const [when, setWhen] = useState<RemindAt | null>(null);

  if (a.kind === 'selectionRefused') return <p className={styles.line}>{a.message}</p>;
  if (a.kind === 'scope') {
    const types = [
      ...new Set(
        (a.items ?? [])
          .filter((i) => i.kind === 'file' && (!a.scopeId || (a.unsupported ?? []).includes(i.path)))
          .map((i) => {
            const name = i.kind === 'file' ? i.name : '';
            const dot = name.lastIndexOf('.');
            return dot >= 0 ? name.slice(dot).toLowerCase() : name;
          }),
      ),
    ];
    const unreadable = types.length > 0 ? t('quickInput.unreadable', { types: types.join(t('quickInput.listSep')) }) : null;
    const words = (a.items ?? []).filter((i) => i.kind !== 'file').map((i) => (i.kind === 'url' ? i.url : i.text));
    return (
      <div className={styles.att}>
        <div className={styles.meta}>
          <span>{a.files > 0 ? t('quickInput.readable', { count: a.files }) : (unreadable ?? t('quickInput.attached', { count: words.length }))}</span>
          <IconBtn icon="close" size="sm" label={t('quickInput.removeAttachment')} onClick={onDrop} />
        </div>
        {a.files > 0 && unreadable && <p className={styles.line}>{unreadable}</p>}
        {dropOverflows(typed ?? '', a) && <p className={styles.line}>{t('quickInput.overflow')}</p>}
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

  const request = action && (action !== 'remind' || when) ? selectionSay(action, a.text, when ?? undefined) : null;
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
        {action === 'remind' ? (
          <>
            <FilterChips
              label={t('quickInput.remindWhen')}
              options={REMIND_AT.map((id) => ({ value: id, label: t(`quickInput.remindAt.${id}`) }))}
              value={when ? [when] : []}
              onChange={(v) => !sending && setWhen((v[0] as RemindAt | undefined) ?? null)}
            />
            <Btn variant="text" size="sm" disabled={sending} disabledReason={t('quickInput.sending')} onClick={() => setAction(null)}>
              {t('common:actions.back')}
            </Btn>
          </>
        ) : (
          <FilterChips
            label={t('quickInput.withText')}
            options={ACTIONS.map((value) => ({ value, label: t(`quickInput.action.${value}`) }))}
            value={action ? [action] : []}
            onChange={(v) => {
              if (sending || !v[0]) return;
              setAction(v[0] as SelectionAction);
              setWhen(null);
            }}
          />
        )}
      </div>
      {request && (
        <div className={styles.preview}>
          <span className={styles.label}>{request.noMemory ? t('quickInput.sendToNoMemory') : action === 'remember' ? t('quickInput.sendToRemember') : t('quickInput.sendTo')}</span>
          <pre className={styles.text} data-say-preview="">
            {request.text}
          </pre>
          <Btn variant="secondary" size="sm" loading={sending} onClick={() => onSend(request)}>
            {t('quickInput.send')}
          </Btn>
        </div>
      )}
    </div>
  );
}
