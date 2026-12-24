// 产物 as the mission's reward strip at the bottom of the detail (交付内容): one item cell per file of the latest version
// with its version in the corner, bright until opened; the pointed-at file's name and how far you got with it beside them.
// A cell's right-click menu opens, reveals, copies its path or writes the previous version back.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Artifact, Task } from '../../domain';
import { FileGlyph, useFileKeys } from '../../features/files';
import { versionWord } from './Papers';
import styles from './Artifacts.module.css';

interface ArtifactsProps {
  task: Pick<Task, 'files' | 'withdrawn'>;
  /** Tells agentd the user opened one. */
  onOpened: (a: Artifact) => Promise<unknown>;
  /** Reads the files again; until it settles the one put back cannot be put back again. */
  reload: () => unknown;
}

export function Artifacts({ task: { files, withdrawn }, onOpened, reload }: ArtifactsProps) {
  const { t } = useTranslation('tasks');
  const [hot, setHot] = useState<string | null>(null);
  const keys = useFileKeys<Artifact>({ onOpened, reload });
  // The name beside the cells: the one pointed at, else the first not yet opened.
  const named = files.find((a) => a.absolute_path === hot) ?? files.find((a) => !a.opened) ?? files[0];
  const seen = (a: Artifact) => t(a.opened ? 'artifacts.opened' : 'artifacts.unopened');
  const tip = (a: Artifact) => [a.path, `v${a.version}`, seen(a)].join(' │ ');
  return (
    <section className={styles.rw} aria-label={t('artifacts.title')}>
      <div className={styles.lab}>{t('artifacts.strip')}</div>
      <div className={styles.bar}>
        {withdrawn ? (
          <p className={styles.gone} role="status">
            {t('artifacts.redacted')}
          </p>
        ) : (
          <>
            <div className={styles.items} role="group" aria-label={t('artifacts.title')}>
              {files.map((a) => (
                <button
                  key={a.absolute_path}
                  type="button"
                  className={styles.item}
                  data-seen={a.opened ? '' : undefined}
                  aria-label={`${a.name} v${a.version}`}
                  title={tip(a)}
                  onPointerEnter={() => setHot(a.absolute_path)}
                  onPointerLeave={() => setHot(null)}
                  onFocus={() => setHot(a.absolute_path)}
                  onBlur={() => setHot(null)}
                  {...keys.bind(a)}
                >
                  <span className={styles.slot} data-stub="ItemSlot" data-seen={a.opened ? '' : undefined}>
                    <FileGlyph name={a.name} size={28} />
                    <small className="num" aria-hidden="true">
                      {`v${a.version}`}
                    </small>
                  </span>
                </button>
              ))}
            </div>
            <span className={styles.nm} title={named ? tip(named) : undefined}>
              <b>{named ? named.name : t('artifacts.noFiles')}</b>
              {named && keys.reverting(named) ? t('artifacts.reverting', { version: named.version - 1 }) : named ? t('artifacts.sub', { version: versionWord(named.version), seen: t(named.opened ? 'artifacts.seenYes' : 'artifacts.seenNo') }) : null}
            </span>
          </>
        )}
      </div>
      {keys.node}
    </section>
  );
}
