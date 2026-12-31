import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { DownloadItem } from '../../bridge/overlays';
import { BREEZE_ENGINE, nameOf, reasonText as whyFailed, sizeText } from '../../domain/components';
import { navRoute, type NavTarget } from '../../shell/nav';
import { Btn } from '../../ui';
import { LoadBar } from '../../ui/game';
import { useBrief } from '../../ui/useBrief';
import { rateText, useRate } from '../../ui/useRate';
import { CARD_TABLE, MOTION_WEIGHTS, SERVICE_COMPONENT, VOICE_ENGINE } from '../../../../protocol/ui-bridge/components.mts';
import { DOWNLOAD_ID } from '../../../../protocol/ui-bridge/desktop.mts';
import { CloseAct } from './bubble/Acts';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import styles from './DownloadsRoot.module.css';

/** The card on 功能 that downloads it again. */
const FEATURE: Readonly<Record<string, string>> = {
  [DOWNLOAD_ID.breeze]: 'tts', [BREEZE_ENGINE]: 'tts', [VOICE_ENGINE]: 'tts', [CARD_TABLE]: 'plugins.card_game', [SERVICE_COMPONENT.mocap]: 'plugins.motion_capture',
  ...Object.fromEntries([SERVICE_COMPONENT.motion, ...Object.values(MOTION_WEIGHTS)].map((id) => [id, 'plugins.motion_generation'])),
};
const pageOf = ({ id, of }: DownloadItem): NavTarget => (Object.hasOwn(FEATURE, id) ? { page: 'features', item: FEATURE[id] }
  : { page: 'settings', group: 'about', item: of === 'component' ? `comp_${id}` : 'update' });

/** `stack.html#/downloads`: what downloads now, in one card at the bottom right of the screen. */
export function DownloadsRoot() {
  const { t } = useTranslation('surfaces');
  const ref = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<DownloadItem[]>([]);
  const [note, tell] = useBrief<string>(4000);
  const { app, downloads, window: win } = getBridge();
  useEffect(() => downloads.onList(setItems), []);
  useRegions(ref);
  const run = (act: Promise<unknown>) => void act.catch((e: unknown) => tell(t('downloads.actFailed', { reason: reasonText(e) })));
  return (
    <div ref={ref} className={panel.cover} data-theme="dark">
      {items.length > 0 && (
        <section className={styles.card} data-region="" aria-label={t('downloads.title')}>
          <div className={styles.top}>
            <b>{t('downloads.title')}</b>
            <CloseAct onClose={() => run(downloads.close())} />
          </div>
          <ul className={styles.list}>
            {items.map((item) => (
              <Row key={item.id} item={item} onCancel={() => run(downloads.cancel(item.id))} onRestart={() => run(app.action('install_update'))} onOpen={() => win.openMain(navRoute(pageOf(item)))} />
            ))}
          </ul>
          {note && <p className={styles.note} role="alert">{note}</p>}
        </section>
      )}
    </div>
  );
}

function Row({ item, onCancel, onRestart, onOpen }: { item: DownloadItem; onCancel: () => void; onRestart: () => void; onOpen: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'settingsGroups']);
  const { id, of, state, fraction, bytes } = item;
  const loading = state === 'downloading' && fraction !== null;
  const done = loading && bytes !== null ? fraction * bytes : null;
  const rate = useRate(done);
  const title = of === 'app' ? t('downloads.app', { version: item.version ?? '' }) : id === DOWNLOAD_ID.speech ? t('downloads.speech') : of === 'voice' ? t('downloads.voice') : (nameOf(id) ?? id);
  const reason = whyFailed(item.why === 'index' ? 'indexReason' : 'jobReason', item.reason ?? '');
  // The words of an unknown reason point to a row's ⓘ, which 查看 leads to.
  const why = item.why === 'index' && item.reason === null ? t('settingsGroups:components.firstUse.noVersion') : reason.info === undefined ? reason.text : t('downloads.unknown');
  const line = state === 'failed' ? t('downloads.failed', { reason: why })
    : state === 'done' || state === 'ready' ? t(`downloads.${state}`)
    : state !== 'downloading' ? t(`settingsGroups:components.running.${state}`)
    : fraction === null ? t('downloads.preparing')
    : [rate !== null && rateText(rate), done !== null && t('downloads.of', { done: sizeText(done), total: sizeText(bytes!) })].filter(Boolean).join(' │ ');
  return (
    <li className={styles.row} data-state={state}>
      <div className={styles.head}>
        <b className={styles.name}>{title}</b>
        {loading && <span className={styles.pct}>{Math.round(fraction * 100)}%</span>}
      </div>
      {loading && <LoadBar fraction={fraction} variant="port" label={t('downloads.progress', { title })} tone="dark" />}
      <div className={styles.foot}>
        <span className={styles.line}>{line}</span>
        {/* The updater and the recognition model's download cannot be stopped. */}
        {(state === 'downloading' || state === 'verifying' || state === 'installing') && of !== 'app' && id !== DOWNLOAD_ID.speech && (
          <Btn size="sm" variant="secondary" label={t('downloads.cancel', { title })} onClick={onCancel}>{t('common:actions.cancel')}</Btn>
        )}
        {state === 'ready' && <Btn size="sm" variant="primary" onClick={onRestart}>{t('settingsGroups:about.update.restartNow')}</Btn>}
        {state === 'failed' && <Btn size="sm" variant="secondary" onClick={onOpen}>{t('common:actions.view')}</Btn>}
      </div>
    </li>
  );
}
