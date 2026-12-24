import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { pathParts } from '../../../../protocol/ui-bridge/values.mts';
import { get, post, seg } from '../../bridge/agentd';
import type { WorkResponse } from '../../bridge/agentd-routes.generated';
import type { WireTurn } from '../../domain';
import { FileGlyph, useFileKeys } from '../../features/files';
import { usePlugins } from '../../shell/plugins';
import { Btn, IconBtn } from '../../ui';
import styles from './ReplyFiles.module.css';

const SHOWN = 4;

/** A name too long for its place loses its middle: the end keeps the extension and the four characters before it. */
function FileName({ name }: { name: string }) {
  const end = /.{0,4}\.[^.\s]{1,10}$/su.exec(name)?.[0] ?? '';
  return (
    <span className={styles.name}>
      <span>{name.slice(0, name.length - end.length)}</span>
      <span>{end}</span>
    </span>
  );
}

/** The files the run of her reply in topic `conv` wrote, one a row. */
export function ReplyFiles({ files, conv }: { files: NonNullable<WireTurn['files']>; conv: string }) {
  const { t } = useTranslation(['tasks', 'motions', 'shell']);
  const qc = useQueryClient();
  const tasksOn = usePlugins().personal_agent;
  const [all, setAll] = useState(false);
  const rows = files.map((f) => ({ ...f, name: pathParts(f.path).at(-1) ?? f.path }));
  const keys = useFileKeys<(typeof rows)[number]>({
    // The tasks page tells which files of a piece of work were opened.
    onOpened: async (f) => {
      if (!tasksOn) return;
      const { work } = await get<WorkResponse>(`/work?limit=100&conversation_id=${encodeURIComponent(conv)}`);
      const of = work.find((w) => w.files.some((x) => x.run_id === f.run_id && x.path === f.path));
      if (of) await post(`/work/${seg(of.id)}/opened`, { path: f.path });
    },
    reload: () => qc.invalidateQueries({ queryKey: ['chat-turns', conv] }),
  });
  const rest = rows.length - SHOWN;
  return (
    <>
      <ul className={styles.files} aria-label={t('artifacts.title')}>
        {(all ? rows : rows.slice(0, SHOWN)).map((f) => {
          const why = keys.broken(f);
          return (
            <li key={f.absolute_path} className={styles.item}>
              <button type="button" className={styles.row} data-broken={why ? '' : undefined} aria-label={f.name} aria-description={why ?? undefined} title={why ? `${f.name}\n${why}` : f.name} {...keys.bind(f)}>
                <FileGlyph name={f.name} size={16} />
                <FileName name={f.name} />
              </button>
              {keys.reveal && (
                <span className={styles.reveal}>
                  <IconBtn icon="folder" size="sm" label={t('artifacts.reveal', { where: t('shell:fileManager') })} onClick={() => keys.reveal!(f)} />
                </span>
              )}
            </li>
          );
        })}
        {rest > 0 && (
          <li className={styles.item}>
            <Btn variant="text" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? t('motions:graph.less') : t('motions:graph.expand', { count: rest })}
            </Btn>
          </li>
        )}
      </ul>
      {keys.node}
    </>
  );
}
