import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { getBridge } from '../../bridge';
import type { PhotoOverlayState } from '../../bridge/overlays';
import { usePhotoFilters } from '../../data/photoFilters';
import { bridgeFailure } from '../../domain/errorText';
import { Btn, Chips, Icon } from '../../ui';
import { GameSeg } from '../../ui/game/GameSeg';
import { DeskRow, NoteLine } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useOverlay } from './hooks/useOverlay';
import { reasonText } from './reason';
import { panelBeside } from './resizeLayout';
import styles from './PhotoRoot.module.css';

/** The picture's sizes, in percent of the pixels she has on the screen. */
const SIZES = [100, 150, 200];
/** The chip of 自动 (she moves by herself) and of no filter: neither a pose nor a filter has an empty id. */
const NONE = '';

/** The last capture: under way, its size, or why it failed. */
type Shot = { busy: true } | { width: number; height: number; file: string } | { error: string } | null;

/** `stack.html#/photo`: 拍照 in one panel beside her: her pose, the filter, the picture's size and place, and the round shutter with the last
 *  result. Native covers her screen with the page while it is open; Esc, 关闭 and a press outside the panel close it. */
export function PhotoRoot() {
  const { t, i18n } = useTranslation(['surfaces', 'common', 'plugins']);
  const [shot, setShot] = useState<Shot>(null);
  const [scale, setScale] = useState(100);
  const photo = getBridge().photo;
  const filters = usePhotoFilters();
  const { ref, box, state, size, note, setNote } = useOverlay<PhotoOverlayState>(photo.onState);
  const fail = (key: 'changeFailed' | 'closeFailed' | 'copyFailed' | 'revealFailed') => (e: unknown) =>
    setNote({ kind: 'err', text: t(`photo.${key}`, { reason: reasonText(e) }) });
  const act = (done: Promise<void>, key: Parameters<typeof fail>[0]) => {
    setNote(null);
    void done.catch(fail(key));
  };
  const close = () => act(photo.close(), 'closeFailed');
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  if (!state) return <div ref={ref} className={panel.cover} />;
  const off = !state.capture;
  const busy = shot !== null && 'busy' in shot;
  const shoot = () => {
    setNote(null);
    if (off || busy) return;
    setShot({ busy: true });
    void photo.capture(scale).then(setShot, (e: unknown) => {
      // The renderer's refusal comes as the detail of a `failed`.
      const { code, detail } = bridgeFailure(e);
      const reason = code === 'not_implemented' || detail === 'unsupported' ? t('photo.unsupported')
        : detail === 'busy' ? t('photo.busy') : detail === 'timeout' ? t('photo.noResponse') : reasonText(e);
      setShot({ error: t('photo.failed', { reason }) });
    });
  };
  const copy = () => {
    setNote(null);
    void photo.copy().then(() => setNote({ kind: 'ok', text: t('photo.copied') }), fail('copyFailed'));
  };
  const at = panelBeside(state.anchor, { width: window.innerWidth, height: window.innerHeight }, { width: size.w, height: size.h });
  return (
    <div ref={ref} className={panel.cover} data-theme="dark">
      <section ref={box} className={`${panel.panel} ${styles.panel}`} data-region aria-label={t('photo.title')} style={{ left: at.x, top: at.y }}>
        <h1 className={styles.title}>{t('photo.title')}</h1>
        {state.poses.length > 0 && (
          <DeskRow label={t('photo.pose')} below={
            <Chips label={t('photo.pose')} value={state.pose ?? NONE}
              options={[{ value: NONE, label: t('shared.auto') }, ...state.poses.map((p) => ({ value: p.id, label: p.title }))]}
              onPick={(id) => act(photo.pose(id === NONE ? null : id), 'changeFailed')} />
          } />
        )}
        {filters && (
          <DeskRow label={t('photo.filter')} below={
            <Chips label={t('photo.filter')} value={state.filter}
              options={[{ value: NONE, label: t('photo.noFilter') }, ...filters.map((f) => ({ value: f.id, label: f.name[i18n.language as UiLanguage] }))]}
              onPick={(id) => act(photo.filter(id), 'changeFailed')} />
          } />
        )}
        <DeskRow label={t('photo.size')} value={
          <GameSeg size="sm" width="auto" label={t('photo.size')} value={String(scale)} onChange={(v) => setScale(Number(v))}
            options={SIZES.map((s) => ({ value: String(s), label: t('photo.times', { n: s / 100 }) }))} />
        } />
        <DeskRow label={t('photo.folder')} value={
          <button type="button" className={styles.folder} title={state.folder} onClick={() => act(photo.folder(), 'changeFailed')}>
            <span>{state.folder.split(/[\\/]/).pop()}</span>
            <Icon name="chev" size={12} />
          </button>
        } />
        <NoteLine note={note} />
        <div className={styles.shoot}>
          <div className={styles.result} role="status">
            {busy ? t('photo.capturing') : shot && 'file' in shot ? (
              <>
                <b title={shot.file}>{t('photo.saved')}</b>
                <span className={styles.pixels}>{Math.round(shot.width)} × {Math.round(shot.height)}</span>
                <span className={styles.acts}>
                  <Btn size="sm" variant="secondary" onClick={copy}>
                    {t('photo.copy')}
                  </Btn>
                  <Btn size="sm" variant="secondary" onClick={() => act(photo.reveal(), 'revealFailed')}>
                    {t('photo.reveal')}
                  </Btn>
                </span>
              </>
            ) : shot && 'error' in shot ? shot.error : off ? t('shared.noCapture') : null}
          </div>
          <span className={styles.close}>
            <Btn size="sm" variant="secondary" onClick={close}>
              {t('common:actions.close')}
            </Btn>
          </span>
          <button type="button" className={`${panel.shut} ${styles.shutter}`} aria-label={t('photo.title')} aria-disabled={off || undefined} aria-busy={busy || undefined} onClick={shoot}>
            <Icon name="camera" size={26} />
          </button>
        </div>
      </section>
    </div>
  );
}
