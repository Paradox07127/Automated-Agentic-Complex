// 明细：开着的项一行一个（星标、名牌和它数什么的 ⓘ、每小时走势、今天和对比值），关着的项在列表下合成一行，底部排序和对比两个分段选择。
// 有去处的一行整行可点，和总览读数去同一处。
import { useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { appNow } from '../../bridge/clock';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, IconBtn, InfoTip, useGameClip } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ITEM_ORDER, ITEMS, SWITCH_LABEL, unitOf, type BriefItem, type BriefItemId, type BriefSwitch } from './briefDay';
import type { BriefTabProps } from './briefTabs';
import { useGo } from './nav';
import styles from './DetailTab.module.css';

type Sort = 'def' | 'up' | 'down';
type Cmp = 'avg' | 'y';

/** 设置页里管这个开关的分组；插件开关带着它的行。 */
const SWITCH_AT: Record<BriefSwitch, { group: string; item?: string }> = {
  scr: { group: 'privacy', item: 'plugins.screen_awareness' },
  read: { group: 'privacy' },
  shot: { group: 'privacy' },
  code: { group: 'privacy', item: 'plugins.coding_sessions' },
  agent: { group: 'perm', item: 'plugins.personal_agent' },
  voice: { group: 'speak' },
};

const W = 240;
const H = 50;

function plain(id: BriefItemId, v: number): string {
  const { kind } = ITEMS[id];
  const unit = unitOf(id, v);
  if (kind === 'usd') return `$${v.toFixed(2)}`;
  if (kind === 'min' || kind === 'sec') {
    const n = Math.round(v);
    const [big, small] = kind === 'min' ? ['h', 'm'] : ['m', 's'];
    const hi = Math.floor(n / 60);
    const lo = n % 60;
    return hi === 0 ? `${lo} ${small}` : lo === 0 ? `${hi} ${big}` : `${hi} ${big} ${lo} ${small}`;
  }
  // 近 7 天均值可以带小数。
  return `${Number.isInteger(v) ? v : v.toFixed(1)}${unit ? ` ${unit}` : ''}`;
}

function Trend({ id, item, lim }: { id: BriefItemId; item: BriefItem; lim: number }) {
  if (item.hours == null) return <span className={styles.total}>{plain(id, item.today)}</span>;
  const hrs = item.hours;
  // 分钟按小时计，一小时最多 60。
  const mx = ITEMS[id].kind === 'min' ? 60 : Math.max(...hrs, 1);
  const px = (h: number) => (h / 24) * W;
  const py = (v: number) => H - 2 - ((H - 6) * v) / mx;
  let d = '';
  for (let h = 0; h < Math.ceil(lim); h++) d += `${h ? 'L' : 'M'}${px(h).toFixed(1)} ${py(hrs[h] ?? 0).toFixed(1)}L${px(Math.min(h + 1, lim)).toFixed(1)} ${py(hrs[h] ?? 0).toFixed(1)}`;
  const ex = px(lim).toFixed(1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${d}L${ex} ${H}L0 ${H}Z`} className={styles.area} />
      <path d={d} className={styles.line} />
      {lim < 24 && <line x1={ex} x2={ex} y1={0} y2={H} className={styles.now} />}
    </svg>
  );
}

export function DetailTab({ day, pins, onPins, links }: BriefTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const go = useGo();
  const [sort, setSort] = useState<Sort>('def');
  const [cmp, setCmp] = useState<Cmp>('avg');
  const list = useRef<HTMLUListElement>(null);
  useGameClip(gameClips.wikiCellIn, list, { autoplay: true });
  const now = new Date(appNow());
  // 今天只画到现在这一刻，单位小时。
  const lim = day.partial ? now.getHours() + now.getMinutes() / 60 : 24;
  const full = pins.length >= 6;

  const refOf = (id: BriefItemId) => (cmp === 'avg' ? day.items[id].avg7 : day.items[id].yesterday);
  const rows = ITEM_ORDER.filter((id) => day.items[id].enabled);
  if (sort !== 'def') {
    // 对比值为 0 时按差值排；没有对比值的排最后。
    const ratio = (id: BriefItemId) => {
      const ref = refOf(id);
      return ref == null ? null : (day.items[id].today - ref) / (ref || 1);
    };
    rows.sort((a, b) => {
      const ra = ratio(a);
      const rb = ratio(b);
      if (ra == null || rb == null) return (ra == null ? 1 : 0) - (rb == null ? 1 : 0);
      return sort === 'up' ? rb - ra : ra - rb;
    });
  }

  const off = ITEM_ORDER.filter((id) => !day.items[id].enabled);
  const offSwitches = (Object.keys(SWITCH_LABEL) as BriefSwitch[]).filter((s) => !day.switches[s] && off.some((id) => ITEMS[id].need.includes(s)));

  const toggle = (id: BriefItemId) => {
    if (pins.includes(id)) onPins(pins.filter((p) => p !== id));
    else if (!full) onPins([...pins, id]);
  };

  const isToday = day.partial;
  const pastLabel = t(isToday ? 'detail.yesterday' : 'detail.dayBefore');

  return (
    <div className={styles.dt}>
      <div className={styles.head} aria-hidden="true">
        <span>{t('detail.item')}</span>
        <span>{t('detail.hourly')}</span>
        <span>{t(isToday ? 'detail.today' : 'detail.day')} │ {cmp === 'avg' ? t('detail.avg') : pastLabel}</span>
      </div>
      <ul ref={list} className={styles.list} aria-label={t('common:nav.breakdown')}>
        {rows.map((id) => {
          const it = day.items[id];
          const meta = ITEMS[id];
          const pinned = pins.includes(id);
          const ref = refOf(id);
          const link = links[id];
          return (
            <li key={id} className={styles.it} data-theme="dark" data-pinned={pinned || undefined} data-g="cell">
              {link && <button type="button" className={styles.hit} aria-label={t('ov.readoutAria', { name: meta.name, amount: plain(id, it.today), to: link.to })} onClick={link.open} />}
              <div className={styles.nm}>
                <span className={styles.star}>
                  <IconBtn
                    icon="star"
                    shape="round"
                    pressed={pinned}
                    disabled={!pinned && full}
                    disabledReason={t('detail.full')}
                    label={t(pinned ? 'detail.unpin' : 'detail.pin', { name: meta.name })}
                    onClick={() => toggle(id)}
                  />
                </span>
                <span className={styles.t}>
                  <span className={styles.name} title={meta.name}>
                    {meta.name}
                  </span>
                  <span className={styles.info}>
                    <InfoTip>{meta.src}</InfoTip>
                  </span>
                </span>
              </div>
              <div className={styles.well} role="img" aria-label={t('detail.trendAria', { name: meta.name })}>
                <Trend id={id} item={it} lim={lim} />
              </div>
              <div className={styles.vals}>
                <b className="num">{plain(id, it.today)}</b>
                <span className="num">
                  {cmp === 'avg' ? t('detail.avg') : pastLabel} {ref == null ? '—' : plain(id, ref)}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {offSwitches.length > 0 && (
        <div className={styles.off}>
          <span>
            <Trans t={t} i18nKey="detail.off" count={off.length} values={{ list: offSwitches.map((s) => SWITCH_LABEL[s]).join(t('listSep')) }} components={{ num: <b className="num" /> }} />
          </span>
          <Btn variant="text" size="sm" onClick={() => go({ page: 'settings', ...SWITCH_AT[offSwitches[0]!] })}>
            {t('common:actions.goToSettings')}
          </Btn>
        </div>
      )}
      <div className={styles.foot}>
        <span className={styles.sel}>
          <span aria-hidden="true">{t('detail.sort')}</span>
          <GameSeg
            size="compact"
            label={t('detail.sort')}
            value={sort}
            options={[
              { value: 'def', label: t('detail.sortDefault') },
              { value: 'up', label: t('detail.sortUp') },
              { value: 'down', label: t('detail.sortDown') },
            ]}
            onChange={(v) => setSort(v as Sort)}
          />
        </span>
        <span className={styles.sel}>
          <span aria-hidden="true">{t('detail.compare')}</span>
          <GameSeg
            size="compact"
            label={t('detail.compare')}
            value={cmp}
            options={[
              { value: 'avg', label: t('detail.avg7') },
              { value: 'y', label: pastLabel },
            ]}
            onChange={(v) => setCmp(v as Cmp)}
          />
        </span>
      </div>
    </div>
  );
}
