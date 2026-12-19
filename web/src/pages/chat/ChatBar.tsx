import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { Btn } from '../../ui';

export interface ChatBarProps {
  /** The character tabs, in the header after the title. */
  tabs: ReactNode;
  /** 停止 while she speaks or a reply or run of this topic goes; absent, no key. */
  onStop?: () => void;
}

/** The page header: the character tabs, and at the right 停止 while she speaks or works here. */
export function ChatBar({ tabs, onStop }: ChatBarProps) {
  const { t } = useTranslation('common');
  return (
    <PageHeaderSlot
      tabs={tabs}
      action={
        onStop && (
          <Btn size="sm" variant="ghost" onClick={onStop}>
            {t('actions.stop')}
          </Btn>
        )
      }
    />
  );
}
