import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, Icon, PageEmpty, useGameClip } from '../../ui';
import styles from './Chat.module.css';

const EXAMPLES = ['morning', 'tired', 'dinner'] as const;

/** Nothing said yet: the empty page with example lines, opening as snsEmptyIn's tips bar; a click puts a line in the composer. */
export function ChatEmpty({ onPick }: { onPick: (text: string) => void }) {
  const { t } = useTranslation('chat');
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsEmptyIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={styles.empty}>
      <div className={styles.tips} data-g="tips">
        <PageEmpty mark={<Icon name="g-chat" />} title={t('examples.none')} desc={t('examples.desc')}>
          <div className={styles.examples}>
            {EXAMPLES.map((id) => (
              <Btn key={id} size="sm" variant="secondary" onClick={() => onPick(t(`examples.${id}`))}>
                {t(`examples.${id}`)}
              </Btn>
            ))}
          </div>
        </PageEmpty>
      </div>
    </div>
  );
}
