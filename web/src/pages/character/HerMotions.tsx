import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import { motionImportReason } from '../../features/character/labels';
import { Btn, Dialog, Empty, ErrBar, IconBtn, SecHead } from '../../ui';
import { DarkRow, GameSeg } from '../../ui/game';
import type { MotionsLibraryItemResponse } from '../../bridge/agentd-routes.generated';
import { forgetHerMotion, herMotionReason, keepHerMotion, readHerMotions } from './api';
import { failed } from './operatorScene';
import styles from './HerMotions.module.css';
import { useKeptError } from '../../data/keptError';

interface HerMotionsProps {
  character: string;
  stamp: number;
  toast: Toast;
  selected: string | null;
  onSelect: (m: { id: string; seconds: number; prompt: string } | null) => void;
  /** Why 动作生成 is off: agentd then lists and deletes her motions but refuses to play, keep or add one. */
  off?: string;
}

export function HerMotions(p: HerMotionsProps) {
  const { t } = useTranslation(['character', 'common']);
  const selected = useRef(p.selected);
  selected.current = p.selected;
  const list = useKeptError(useQuery({
    queryKey: ['character', 'her-motions', p.character],
    // `pick`: the pick when the read went out; only a read sent after it can tell that it is gone.
    queryFn: async () => ({ pick: selected.current, ...(await readHerMotions()) }),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  }));
  const again = () => void list.refetch();
  useEffect(again, [p.stamp]);
  const [removing, setRemoving] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // null: 收藏 while it has any, else 最近.
  const [view, setView] = useState<'kept' | 'recent' | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const qc = useQueryClient();
  // agentd lets an old recent one go and says nothing: the bar must not keep playing it.
  const lost = list.data != null && p.selected != null && list.data.pick === p.selected && !list.data.rows.some((m) => m.id === p.selected);
  useEffect(() => {
    if (lost) p.onSelect(null);
  }, [lost]);

  const show = (m: MotionsLibraryItemResponse) => {
    p.onSelect({ id: m.id, seconds: m.length_s, prompt: m.prompt });
    void getBridge().avatar.preview.playGenerated(m.id).catch((e: unknown) => {
      failed(t('generate.play'), p.toast)(e);
      again();
    });
  };
  const fail = (key: 'keep' | 'unkeep' | 'remove' | 'add', reason: string) => p.toast(t(`herMotions.failed.${key}`, { reason }), { severity: 'danger' });
  const settled = (id: string) => () => {
    setBusyId((cur) => (cur === id ? null : cur));
    again();
  };
  const keep = (m: MotionsLibraryItemResponse) => {
    setBusyId(m.id);
    void keepHerMotion(m.id, !m.kept).catch((e: unknown) => fail(m.kept ? 'unkeep' : 'keep', herMotionReason(e))).finally(settled(m.id));
  };
  const add = (m: MotionsLibraryItemResponse) => {
    setAddingId(m.id);
    void getBridge().character.addHerMotion(p.character, m.id, m.prompt).then((r) => {
      if (!r.ok) return fail('add', motionImportReason(r.reason, r.detail));
      p.toast(t('herMotions.added', { title: r.action.title }));
      for (const key of ['motions', 'importedMotions', 'motion-graph', 'motion-groups']) void qc.invalidateQueries({ queryKey: ['character', key] });
    }, (e: unknown) => fail('add', herMotionReason(e))).finally(() => setAddingId(null));
  };
  const remove = (id: string) => {
    setRemoving(null);
    setBusyId(id);
    void forgetHerMotion(id).then(() => {
      if (id === selected.current) p.onSelect(null);
    }, (e: unknown) => fail('remove', herMotionReason(e))).finally(settled(id));
  };

  const rows = (!list.isError && list.data?.rows) || [];
  const kept = rows.filter((m) => m.kept);
  const recent = rows.filter((m) => !m.kept);
  const pick = rows.find((m) => m.id === p.selected);
  if (pick && p.selected !== seen) {
    setSeen(p.selected);
    setView(pick.kept ? 'kept' : 'recent');
  }
  const at = kept.length === 0 ? 'recent' : recent.length === 0 ? 'kept' : (view ?? 'kept');
  const shown = at === 'kept' ? kept : recent;
  const groups = [
    { value: 'kept', label: `${t('herMotions.kept')} ${kept.length}`, disabled: kept.length === 0 },
    { value: 'recent', label: `${t('herMotions.recent')} ${recent.length}/${list.data?.recentLimit ?? 0}`, disabled: recent.length === 0 },
  ];
  return (
    <section className={styles.her} aria-label={t('herMotions.title')} data-her-motions="">
      <SecHead
        title={t('herMotions.title')}
        right={rows.length > 0 && <GameSeg label={t('herMotions.group')} options={groups} value={at} onChange={(v) => setView(v as 'kept' | 'recent')} />}
      />
      {list.isError ? (
        <ErrBar message={t('herMotions.readFailed', { error: herMotionReason(list.error) })} onRetry={again} />
      ) : !list.data ? null : rows.length === 0 ? (
        <Empty size="compact" title={t('herMotions.empty')} />
      ) : (
        <div className={styles.list} role="list" aria-label={t(`herMotions.${at}`)}>
          {shown.map((m) => (
            <div key={m.id} role="listitem" data-her-motion={m.id} data-source={m.source} data-kept={m.kept || undefined}>
              <DarkRow
                compact
                title={<span title={m.prompt}>{m.prompt}</span>}
                sub={`${t(`herMotions.source.${m.source}`)} │ ${t('generate.seconds', { seconds: m.length_s.toFixed(1) })}`}
                selected={p.selected === m.id}
                onPress={p.off == null ? () => show(m) : undefined}
                end={
                  <>
                    {m.kept && (
                      <Btn size="sm" loading={addingId === m.id} disabled={p.off != null || addingId != null || busyId === m.id} disabledReason={p.off ?? (addingId != null ? t('herMotions.adding') : undefined)} onClick={() => add(m)}>
                        {t('herMotions.addToTable')}
                      </Btn>
                    )}
                    <IconBtn icon="star" size="sm" label={m.kept ? t('herMotions.unkeep') : t('herMotions.keep')} pressed={m.kept} disabled={p.off != null || busyId === m.id} disabledReason={p.off} onClick={() => keep(m)} />
                    <IconBtn icon="del" size="sm" label={t('common:actions.delete')} disabled={busyId === m.id} onClick={() => setRemoving(m.id)} />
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
          danger
          title={t('herMotions.remove')}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={() => setRemoving(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn variant="danger" tail="del" onClick={() => remove(removing)}>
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
