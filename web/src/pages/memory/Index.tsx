import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { pictureUrl, useUserAvatar } from '../../data/userAvatar';
import { useGameClip } from '../../ui';
import { UserHead, YouPlate } from '../../ui/game';
import { AvatarPicker } from './AvatarPicker';
import styles from './Index.module.css';

export function LeftCol({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useGameClip(gameClips.wikiGroupIn, ref, { autoplay: true });
  return (
    <nav ref={ref} className={styles.lcol} data-g="groups" aria-label={label}>
      {children}
    </nav>
  );
}

/** The nameplate: what the character calls the user; it is the 档案 category's cell. `name` is null when there is none, undefined
 *  until the memories are read; `hint` says how a name gets recorded. */
export function Plate({ name, hint, selected, onClick }: { name: string | null | undefined; hint: boolean; selected: boolean; onClick: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const [picking, setPicking] = useState(false);
  const { picture, own } = useUserAvatar();
  return (
    <div className={styles.plate}>
      <YouPlate
        name={name === undefined ? '—' : name}
        note={name != null ? t('plate.nameNote') : hint && name === null ? t('plate.noNameHint') : undefined}
        empty={t('plate.noName')}
        label={name ? t('plate.label', { name }) : t('common:nav.profile')}
        pressed={selected}
        onClick={onClick}
        avatar={<UserHead src={picture ? pictureUrl(picture) : undefined} soft={!own} shape="round" />}
        avatarLabel={t('avatar.edit')}
        onAvatar={() => setPicking(true)}
      />
      {picking && <AvatarPicker onClose={() => setPicking(false)} />}
    </div>
  );
}
