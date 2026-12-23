import { Trans, useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { FeatureJumpRow } from '../FeatureJumpRow';
import { Fold, StatusTag } from '../../../ui';
import { OutboundPlate } from '../Outbound';
import { PermissionRow } from '../PermissionRow';
import { permUsers, type PermRow } from '../perms';
import { labelOf, usePluginsOn } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { DataSections } from './Data';
import styles from '../groups.module.css';

function Redactions({ items }: { items: Array<{ label: string; count: number }> }) {
  return items.map((r, i) => (
    <span key={r.label}>
      {i > 0 && ' │ '}
      {r.label} <span className="num">{r.count}</span>
    </span>
  ));
}

export function SeeGroup() {
  const { t } = useTranslation('settingsGroups');
  const { diag, item, hl, perms } = useSettings();
  const c = useControls();

  return (
    <>
      <OutboundPlate />

      <SetSection title={t('see.maskSection')} info={t('see.maskInfo')}>
        {/* The coarse beat reads it with 屏幕感知 off too: no band holds it. */}
        <SetRow id="keys" title={labelOf('keys')} desc={t('see.keysDesc')} control={c.toggle('keys')} />
        <SetRow
          id="mask"
          title={labelOf('mask')}
          // The two-line foot that shows a row's description on the page has no room left for the counts.
          subtitle={diag.redactions ? <Trans t={t} i18nKey="see.masked" components={{ list: <Redactions items={diag.redactions} /> }} /> : undefined}
          desc={t('see.maskDesc')}
          control={c.toggle('mask')}
        />
        <FeatureJumpRow plugin="screen_awareness" id="feature-screen_awareness-exclude" title={labelOf('exclude')} desc={i18next.t('settings:featureBoard.jump.excludeDesc')} />
      </SetSection>

      <PermSection open={[item, hl].some((x) => x != null && perms.some((p) => p.kind === x))} />

      <DataSections />
    </>
  );
}

/** 系统权限: open while one a running feature needs is missing; one none uses is listed greyed. */
function PermSection({ open: linked }: { open: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, perms } = useSettings();
  const { plugins } = usePluginsOn();
  const needing = (p: PermRow) => permUsers(p.kind, plugins, model.value('sysnotify') === true, true);
  const known = perms.filter((p) => p.state !== 'loading' && p.state !== 'unread' && p.state !== 'unsupported');
  const granted = known.filter((p) => p.state === 'granted').length;
  const missing = known.filter((p) => p.state !== 'granted' && needing(p).length > 0);
  const reading = perms.some((p) => p.state === 'loading');
  const unread = perms.some((p) => p.state === 'unread');
  // A kind this system has not got is not listed (Windows asks for the microphone and notifications only).
  const rows = perms.filter((p) => p.state !== 'unsupported');

  const summary = reading ? (
    <StatusTag state="idle" label={t('act.permState.loading')} />
  ) : unread ? (
    <StatusTag state="idle" label={t('act.permState.unread')} />
  ) : missing.length ? (
    <StatusTag state="waiting" label={t('act.perm.summary', { granted, missing: missing.length })} />
  ) : (
    <StatusTag state="ok" label={granted === known.length ? t('act.perm.allGranted') : i18next.t('settings:perms.neededGranted')} />
  );

  return (
    <SetSection title={t('act.perm.section')}>
      <SetRow
        id="perms"
        title={labelOf('perms')}
        desc={missing.length ? t('act.perm.missingDesc', { features: [...new Set(missing.flatMap(needing))].join(t('shared.listSep')) }) : t('act.perm.desc')}
        descTone={missing.length ? 'attention' : undefined}
        control={summary}
      />
      <div className={styles.sub}>
        <Fold id="perm.list" label={t('act.perm.list')} count={rows.length} rows={rows.length} autoOpen={linked || missing.length > 0}>
          {rows.map((p) => <PermissionRow key={p.kind} p={p} />)}
        </Fold>
      </div>
    </SetSection>
  );
}
