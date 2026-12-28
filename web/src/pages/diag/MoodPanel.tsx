import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get } from '../../bridge/agentd';
import type { DiagMoodResponse } from '../../bridge/agentd-routes.generated';
import { dayKey } from '../../domain/time';
import { isoToMs, MINUTE } from '../../domain/units';
import i18next from '../../i18n';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { ReadIssue, SecHead, Skel } from '../../ui';
import { ReadTick } from '../../ui/game';
import table from './GatePanel.module.css';
import view from './UsageView.module.css';

const stamp = (at: number) => `${dayKey(at).slice(5)} ${formatClock(at)}`;
const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(2)}`;

/** Her mood now, its last changes, and what has not shown for 7 days. */
export function MoodPanel() {
  const { t } = useTranslation(['diag', 'character']);
  const q = useQuery({ queryKey: ['diag', 'mood'], queryFn: () => get<DiagMoodResponse>('/diag/mood'), refetchInterval: MINUTE, refetchOnMount: 'always' });
  const word = (w: DiagMoodResponse['word']) => t(`mood.word.${w}`);
  const d = q.data;
  const unseen = d && ([
    ['moods', d.unseen.moods.map(word)],
    ['acts', d.unseen.acts.map((a) => t(`character:temper.like.${a}`))],
    ['lines', d.unseen.lines.map((l) => t(`mood.line.${l}`))],
  ] as const).filter(([, names]) => names.length > 0);
  return (
    <section className={view.panel} aria-label={t('mood.title')}>
      <SecHead title={t('mood.title')} />
      <ReadIssue q={q} what={t('mood.title')} />
      {!d ? (
        <Skel rows={4} still={q.isError} />
      ) : (
        <>
          <div className={view.sums}>
            <ReadTick value={d.on ? word(d.word) : t('mood.off')} label={t('mood.now')} />
            <ReadTick value={d.numbers ? signed(d.numbers.x) : '—'} label={t('mood.x')} tone="ink" />
            <ReadTick value={d.numbers ? signed(d.numbers.y) : '—'} label={t('mood.y')} tone="ink" />
          </div>
          {d.changes.length > 0 && (
            <table className={table.table} aria-label={t('mood.changes')}>
              <thead>
                <tr>
                  <th scope="col">{t('mood.at')}</th>
                  <th scope="col">{t('mood.changes')}</th>
                  <th scope="col">{t('mood.by')}</th>
                  <th scope="col">{t('mood.x')}</th>
                  <th scope="col">{t('mood.y')}</th>
                </tr>
              </thead>
              <tbody>
                {d.changes.map((c) => (
                  <tr key={`${c.at}${c.after}`}>
                    <td className="num">{stamp(isoToMs(c.at))}</td>
                    <td>{`${word(c.before)} → ${word(c.after)}`}</td>
                    <td>{t(`mood.group.${c.group ?? 'time'}`)}</td>
                    <td className="num">{signed(c.x)}</td>
                    <td className="num">{signed(c.y)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {unseen && unseen.length > 0 && (
            <table className={table.table}>
              <caption className={table.caption}>{t('mood.unseen.title')}</caption>
              <tbody>
                {unseen.map(([kind, names]) => (
                  <tr key={kind}>
                    <th scope="row">{t(`mood.unseen.${kind}`)}</th>
                    <td>{names.join(i18next.t('appCommon:listSeparator'))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
