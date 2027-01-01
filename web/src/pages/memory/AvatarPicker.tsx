import { useRef, type ReactNode } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { SettingValue } from '../../bridge/settings';
import { writeSettings } from '../../data/settings';
import { frameUrl, gameAvatars, pictureUrl, saveOwnAvatar, useUserAvatar } from '../../data/userAvatar';
import { shellReason } from '../../domain/errorText';
import { toast } from '../../shell/toast';
import { Icon } from '../../ui';
import { Pop } from '../../ui/game';
import styles from './AvatarPicker.module.css';

/** One save at a time, across a picker closed and opened again. */
const SAVING = ['userAvatar'] as const;

/** The user's avatar and the frame round it; a press takes it at once. */
export function AvatarPicker({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('memory');
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const busy = useIsMutating({ mutationKey: SAVING }) > 0;
  const now = useUserAvatar();
  const { pictures, frames } = gameAvatars();
  const { mutate: take } = useMutation({
    mutationKey: SAVING,
    mutationFn: (save: () => Promise<{ error?: string; message?: string } | null>) => save(),
    onSuccess: (reply) => {
      if (reply === null) toast(t('avatar.unreadable'), { severity: 'danger' });
      else if (reply.error) toast(t('avatar.failed', { reason: reply.message ?? shellReason({ code: reply.error }) }), { severity: 'danger' });
    },
    onError: (e) => toast(t('avatar.failed', { reason: shellReason(e) }), { severity: 'danger' }),
  });
  const set = (changes: Record<string, SettingValue>) => take(() => writeSettings(client, changes));
  const tile = (key: string, label: string, on: boolean, onClick: () => void, children: ReactNode) => (
    <button key={key} type="button" className={styles.tile} aria-label={label} title={label} aria-pressed={on} disabled={busy} onClick={onClick}>
      {children}
    </button>
  );
  return (
    <Pop open title={t('avatar.title')} width={680} onClose={onClose}>
      <div className={styles.grid} role="group" aria-label={t('avatar.title')}>
        <input
          ref={input}
          type="file"
          hidden
          accept="image/*"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) take(() => saveOwnAvatar(client, file));
            // The same file picked again reports a change only from an empty input.
            e.target.value = '';
          }}
        />
        <button type="button" className={styles.upload} disabled={busy} onClick={() => input.current?.click()}>
          <Icon name="upload" size={18} />
          <span>{t('avatar.upload')}</span>
        </button>
        {tile('none', t('avatar.none'), now.picture === '', () => set({ userAvatar: '' }), <Icon name="user" size={26} />)}
        {now.own && tile('own', t('avatar.own'), true, () => {}, <img src={pictureUrl(now.picture)} alt="" />)}
        {pictures.map((id) => tile(id, t('avatar.picture', { n: id }), now.picture === id, () => set({ userAvatar: id }), <img data-soft="" src={pictureUrl(id)} alt="" />))}
      </div>
      {frames.length > 0 && (
        <>
          <h3 className={styles.sub}>{t('avatar.frames')}</h3>
          <div className={styles.grid} role="group" aria-label={t('avatar.frames')}>
            {tile('none', t('avatar.noFrame'), now.frame === '', () => set({ userAvatarFrame: '' }), <Icon name="close" size={18} />)}
            {frames.map((id) => tile(id, t('avatar.frame', { n: id }), now.frame === id, () => set({ userAvatarFrame: id }), <img src={frameUrl(id)} alt="" />))}
          </div>
        </>
      )}
    </Pop>
  );
}
