// 角色页 动作 →「生成」under the try block: 角色的动作, the motions she made from chat, while idle or from the user's words. A row
// plays on the live preview; its keys have her do it once on the desktop, keep it, or delete it.
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { Toast } from '../../features/character/feedback';
import { Btn, Dialog, Empty, ErrBar, Icon, IconBtn, SecHead, type IconName } from '../../ui';
import { DarkRow, WhiteCapsule } from '../../ui/game';
import { forgetHerMotion, herMotionReason, keepHerMotion, playHerMotion, readHerMotions, type HerMotion, type HerMotionSource } from './api';
import { failed } from './operatorScene';
import styles from './HerMotions.module.css';

export interface HerMotionsProps {
  /** The character the page shows; another one reads her list anew. */
  character: string;
  /** Changes after a try made a motion, which joins the list. */
  stamp: number;
  toast: Toast;
}

const SOURCE_ICON: Record<HerMotionSource, IconName> = { chat: 'g-chat', ambient: 'moonz', try: 'user' };

type Read = { rows: HerMotion[] } | { error: string } | null;

export function HerMotions(p: HerMotionsProps) {
  const { t } = useTranslation(['character', 'common']);
  const [read, setRead] = useState<{ character: string; read: Read }>({ character: p.character, read: null });
  const [reads, setReads] = useState(0);
  const [preview, setPreview] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  useEffect(() => {
    // Only the newest read lands: an older one may answer after it.
    let on = true;
    const character = p.character;
    readHerMotions().then(
      (rows) => on && setRead({ character, read: { rows } }),
      (e: unknown) => on && setRead({ character, read: { error: herMotionReason(e) } }),
    );
    return () => {
      on = false;
    };
  }, [p.character, p.stamp, reads]);
  const again = () => setReads((n) => n + 1);
  const now = read.character === p.character ? read.read : null;

  const show = (id: string) => {
    setPreview(id);
    void getBridge().avatar.preview.playGenerated(id).catch(failed(t('generate.play'), p.toast));
  };
  const fail = (key: 'keep' | 'unkeep' | 'remove' | 'play', reason: string) => p.toast(t(`herMotions.failed.${key}`, { reason }), { severity: 'danger' });
  const keep = (m: HerMotion) =>
    void keepHerMotion(m.id, !m.kept).then(again, (e: unknown) => {
      fail(m.kept ? 'unkeep' : 'keep', herMotionReason(e));
      again();
    });
  const play = (id: string) =>
    void playHerMotion(id).then(
      (r) => {
        if (!r.accepted) fail('play', herMotionReason(r.reason ?? ''));
        again();
      },
      (e: unknown) => {
        fail('play', herMotionReason(e));
        again();
      },
    );
  const remove = (id: string) => {
    setRemoving(null);
    void forgetHerMotion(id).then(again, (e: unknown) => {
      fail('remove', herMotionReason(e));
      again();
    });
  };

  // Kept ones first, each part newest first as agentd sends them.
  const rows = now && 'rows' in now ? [...now.rows.filter((m) => m.kept), ...now.rows.filter((m) => !m.kept)] : [];
  return (
    <section className={styles.her} aria-label={t('herMotions.title')} data-her-motions="">
      <SecHead title={t('herMotions.title')} {...(rows.length > 0 ? { count: rows.length } : {})} />
      {now === null ? null : 'error' in now ? (
        <ErrBar message={t('herMotions.readFailed', { error: now.error })} onRetry={again} />
      ) : rows.length === 0 ? (
        <Empty size="compact" title={t('herMotions.empty')} />
      ) : (
        <div className={styles.list} role="list" aria-label={t('herMotions.title')}>
          {rows.map((m) => (
            <div key={m.id} role="listitem" data-her-motion={m.id} data-source={m.source} data-kept={m.kept || undefined}>
              <DarkRow
                compact
                lead={
                  <span className={styles.source} title={t(`herMotions.source.${m.source}`)}>
                    <Icon name={SOURCE_ICON[m.source]} size={14} />
                  </span>
                }
                title={<span title={m.prompt}>{m.prompt}</span>}
                sub={t('generate.seconds', { seconds: m.seconds.toFixed(1) })}
                selected={preview === m.id}
                onPress={() => show(m.id)}
                end={
                  <>
                    <WhiteCapsule label={t('herMotions.playOnce')} icon="play" size="sm" onClick={() => play(m.id)} />
                    <IconBtn icon="star" size="sm" label={m.kept ? t('herMotions.unkeep') : t('herMotions.keep')} pressed={m.kept} onClick={() => keep(m)} />
                    <IconBtn icon="del" size="sm" label={t('common:actions.delete')} onClick={() => setRemoving(m.id)} />
                  </>
                }
              />
            </div>
          ))}
        </div>
      )}
      {removing !== null && (
        <Dialog
          open
          title={t('herMotions.remove')}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Btn variant="secondary" onClick={() => setRemoving(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn variant="danger" onClick={() => remove(removing)}>
                {t('common:actions.delete')}
              </Btn>
            </>
          }
        >
          <p>{t('herMotions.removeNote')}</p>
        </Dialog>
      )}
    </section>
  );
}
