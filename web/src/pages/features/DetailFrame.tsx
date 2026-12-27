import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Icon, InfoTip, SRowCompactScope, Switch, type IconName } from '../../ui';
import { FeatureIcon, GameSeg, type KitGlyphName } from '../../ui/game';
import type { FeatureState } from './graph';
import styles from './board.module.css';

export type DetailTab = 'intro' | 'set';

/** What the board holds for the panel, whichever feature it shows. */
export interface FrameState {
  /** side: beside the tree; cover: over the page in a window too narrow for both; full: opened out over it. */
  mode: 'side' | 'cover' | 'full';
  /** 精简: the description goes into the ⓘ. */
  brief: boolean;
  /** The tab turned to; null for the feature's own first one. */
  tab: DetailTab | null;
  onTab: (tab: DetailTab) => void;
  onOpen: (open: boolean) => void;
  onClose: () => void;
}

interface DetailFrameProps extends FrameState {
  /** `set-<row>` of the feature's switch, for a link to it and a tour. */
  anchor?: string;
  name: string;
  icon: readonly [KitGlyphName, number];
  src?: string | null | undefined;
  state: FeatureState;
  what: string;
  /** The rest of what the ⓘ says. */
  tip?: string;
  mark?: ReactNode;
  power: { on: boolean; disabled?: boolean; disabledReason?: string; onChange: (on: boolean) => void } | null;
  /** Why it cannot be used and the way to fix it. */
  notice: ReactNode;
  links: ReactNode;
  /** The tab shown first. */
  first: DetailTab;
  intro: ReactNode;
  /** Opened out: what stands under the head beside the switch. */
  aside?: ReactNode;
  settings: ReactNode;
}

function RoundKey({ icon, label, focus, onClick }: { icon: IconName; label: string; focus?: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) ref.current!.focus({ preventScroll: true });
  }, [focus]);
  return (
    <button ref={ref} type="button" className={styles.round} aria-label={label} title={label} onClick={onClick}>
      <Icon name={icon} size={16} />
    </button>
  );
}

/** A feature's details: its name, switch and notice over 介绍 and 设置; opened out, the three stand side by side. */
export function DetailFrame({ mode, brief, tab, onTab, onOpen, onClose, anchor, name, icon: [glyph, px], src, state, what, tip, mark, power, notice, links, first, intro, aside, settings }: DetailFrameProps) {
  const { t } = useTranslation('settings');
  // The tab stays what it was at first, also once the switch is turned.
  const [home] = useState(first);
  const shown = tab ?? home;
  const full = mode === 'full';
  const [was, setWas] = useState(mode);
  const [turned, setTurned] = useState(false);
  if (was !== mode) {
    setWas(mode);
    setTurned(true);
  }
  const back = useRef<HTMLButtonElement>(null);
  // Over the page, the panel takes the focus: the node it opened from is covered.
  useEffect(() => {
    if (mode === 'cover') back.current!.focus({ preventScroll: true });
  }, [mode]);
  const close = <RoundKey icon="close" label={t('featureBoard.key.close')} onClick={onClose} />;
  const info = [brief ? what : '', tip].filter(Boolean).join(' ');
  return (
    <div className={styles.detail} data-mode={mode}>
      {mode === 'side' && (
        <div className={styles.keys}>
          {close}
          <RoundKey icon="expand" label={t('featureBoard.key.expand')} focus={turned} onClick={() => onOpen(true)} />
        </div>
      )}
      <header className={styles.dh} id={anchor} data-nav-target={anchor}>
        {mode === 'cover' && (
          <Btn ref={back} size="sm" variant="secondary" icon="chevl" onClick={onClose}>
            {t('featureBoard.key.back')}
          </Btn>
        )}
        {full && (
          <div className={styles.keys}>
            <RoundKey icon="fold" label={t('featureBoard.key.fold')} focus onClick={() => onOpen(false)} />
            {close}
          </div>
        )}
        <div className={styles.top}>
          <FeatureIcon name={glyph} src={src} size={Math.round((px * 4) / 3)} tile={54} state={state} />
          <h3 className={styles.dname}>
            <span>{name}</span>
            {info && <InfoTip>{info}</InfoTip>}
            {mark}
          </h3>
          {power && (
            // A tour frames the switch alone.
            <span className={styles.power} data-guide={anchor} data-on={power.on}>
              <Switch checked={power.on} label={name} width={104} disabled={power.disabled ?? false} {...(power.disabledReason && { disabledReason: power.disabledReason })} onChange={power.onChange} />
            </span>
          )}
          {!brief && <p className={styles.what}>{what}</p>}
        </div>
        {notice && (
          <SRowCompactScope desc="under">
            <div className={styles.notice}>{notice}</div>
          </SRowCompactScope>
        )}
        <div className={styles.bar}>
          {!full && (
            <GameSeg
              size="sm"
              width={184}
              label={t('featureBoard.tab.label')}
              value={shown}
              onChange={(v) => onTab(v as DetailTab)}
              options={(['intro', 'set'] as const).map((v) => ({ value: v, label: t(`featureBoard.tab.${v}`) }))}
            />
          )}
          <span className={styles.links}>{links}</span>
        </div>
        {aside}
      </header>
      {/* Both stay mounted, so each keeps its place and what was typed in it. */}
      <section className={styles.body} aria-label={t('featureBoard.tab.intro')} hidden={!full && shown !== 'intro'}>
        {intro}
      </section>
      <section className={styles.body} aria-label={t('featureBoard.tab.set')} hidden={!full && shown !== 'set'}>
        <SRowCompactScope desc={brief ? 'tip' : 'under'}>{settings}</SRowCompactScope>
      </section>
    </div>
  );
}

/** A part of 介绍: its name, a rule to the edge and what stands at its end, then its rows. */
export function Part({ title, end, rows, mates }: { title: string; end?: ReactNode; rows: ReadonlyArray<{ key: string; name: ReactNode; value: ReactNode }>; mates?: boolean }) {
  if (rows.length === 0) return null;
  return (
    <>
      <h4 className={styles.sec}>
        <span>{title}</span>
        {end}
      </h4>
      <dl className={styles.kv} data-mates={mates || undefined}>
        {rows.map((r) => (
          <div key={r.key}>
            <dt>{r.name}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
