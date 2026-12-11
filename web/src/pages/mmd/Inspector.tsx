import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { CharacterEntry, MmdDetail, MmdEntry } from '../../bridge';
import { Btn } from '../../ui';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import { ReadError, stateOf } from './Library';
import styles from './Inspector.module.css';

/** How many unmapped morph names the inspector spells out. */
const UNMAPPED_SHOWN = 4;

const offsetText = (s: number) => i18next.t('mmd:inspector.offset', { value: `${s < 0 ? '−' : s > 0 ? '+' : ''}${Math.abs(s).toFixed(3)}` });

const stateText = (s: 'baked' | 'pending') => i18next.t(s === 'baked' ? 'mmd:inspector.synced' : 'mmd:library.awaitingSync');

interface InspectorProps {
  entry: MmdEntry;
  /** `mmd.detail` of it; null while it is read, when no character has it baked, and when the read failed. */
  detail: MmdDetail | null;
  /** The failed read's sentence; null while it is read, once read, and when no character has it baked. */
  readError: string | null;
  onRetry: () => void;
  roster: CharacterEntry[];
  editOff: string | null;
  onMedia: () => void;
  onRename: () => void;
  onRemove: () => void;
}

/** 检查器「当前舞蹈」，在选中的行下面展开：动作文件、口型、镜头、音源、每个角色的同步、没对上的表情；底下换音源、改名、删除。没有的项不画。 */
export function Inspector({ entry, detail, readError, onRetry, roster, editOff, onMedia, onRename, onRemove }: InspectorProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const face = detail?.face;
  const cam = detail?.camera;
  const bgm = detail?.bgm;
  const unmapped = face?.unmapped ?? [];
  return (
    <section className={styles.insp} data-theme="dark" aria-label={t('inspector.aria')} data-mmd-detail={entry.id}>
      {readError != null && <ReadError message={readError} onRetry={onRetry} />}
      <dl className={styles.facts}>
        {detail?.source != null && (
          <Fact k={t('inspector.motion')} at="source">
            <span className={styles.file} title={detail.source}>
              {detail.source}
            </span>
          </Fact>
        )}
        {face && (
          <Fact k={t('library.lipSync')} at="face">
            <span>
              <Trans t={t} i18nKey="inspector.mapped" values={{ n: face.mapped.length }} components={{ b: <b className={styles.y} /> }} />
            </span>
            <span className={styles.m}>{t(face.blinkFromDance ? 'inspector.danceBlink' : 'inspector.autoBlink')}</span>
          </Fact>
        )}
        {cam && (
          <Fact k={t('library.camera')} at="camera">
            <span>
              <Trans t={t} i18nKey="inspector.cuts" values={{ n: cam.cuts.length }} components={{ b: <b className={styles.y} /> }} />
            </span>
            <span className={styles.m}>{t('inspector.fov', { from: Math.round(cam.fovDeg[0]), to: Math.round(cam.fovDeg[1]) })}</span>
          </Fact>
        )}
        {bgm && (
          <Fact k={t('import.audio')} at="bgm">
            <span className={styles.file} title={bgm.name}>
              {bgm.name}
            </span>
            {bgm.offsetS != null && <span className={styles.m}>{offsetText(bgm.offsetS)}</span>}
          </Fact>
        )}
        <Fact k={t('common:nav.operator')} at="characters">
          <ul className={styles.who} aria-label={t('inspector.syncAria')}>
            {roster.map((c) => {
              const s = stateOf(entry, c.id);
              const why = s.state === 'failed' ? motionImportReason(s.reason ?? '', undefined) : null;
              return (
                <li key={c.id} className={styles.ch} data-state={s.state} title={why ?? undefined}>
                  <span className={styles.av} aria-hidden="true">
                    {c.head && <img src={c.head} alt="" onError={(ev) => void (ev.currentTarget.hidden = true)} />}
                  </span>
                  <span className={styles.chn}>{c.name}</span>
                  <span className={styles.st}>{why ?? stateText(s.state as 'baked' | 'pending')}</span>
                </li>
              );
            })}
          </ul>
        </Fact>
        {unmapped.length > 0 && (
          <Fact k={t('inspector.unmapped')} at="unmapped">
            <span className={styles.miss} title={unmapped.join(t('listSep'))}>
              <Trans t={t} i18nKey="inspector.unmappedList" values={{ n: unmapped.length, list: unmapped.slice(0, UNMAPPED_SHOWN).join(t('listSep')) }} components={{ num: <span className="num" /> }} />
              {unmapped.length > UNMAPPED_SHOWN ? '…' : ''}
            </span>
          </Fact>
        )}
      </dl>
      <div className={styles.ops} role="group" aria-label={t('inspector.opsAria')}>
        <Btn variant="secondary" label={t('inspector.changeAudio')} disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onMedia}>
          {t('inspector.changeAudio')}
        </Btn>
        <Btn variant="secondary" label={t('inspector.rename')} disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onRename}>
          {t('inspector.rename')}
        </Btn>
        <Btn variant="secondary" label={t('common:actions.delete')} disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onRemove}>
          {t('common:actions.delete')}
        </Btn>
      </div>
    </section>
  );
}

function Fact({ k, at, children }: { k: string; at: string; children: ReactNode }) {
  return (
    <div className={styles.fact} data-fact={at}>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}
