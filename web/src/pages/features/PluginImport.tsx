import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type PickedHandle } from '../../bridge';
import { post, seg } from '../../bridge/agentd';
import { errText } from '../../features/error/errText';
import { localized, PLUGIN_TABLE_KEY, type UserPlugin } from '../../shell/pluginTable';
import { toast } from '../../shell/toast';
import { Btn, KV } from '../../ui';
import { Pop } from '../../ui/game';
import { useSettings } from '../settings/ctx';
import { usePluginFlip } from '../settings/flip';
import { costText, nameOf } from './entries';
import { unmet } from './graph';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

interface Staged {
  token: string;
  preview: UserPlugin;
}

/**
 * 导入插件…: the shell's open panel picks a package (or, where one panel cannot take both, 导入插件文件夹… a folder), agentd
 * checks it (POST /plugins/install), and the yellow-headed window shows where it is from and what it needs, sends and costs.
 * 安装 confirms it (POST /plugins/install/:token), turning on the built-ins it needs that are off; 取消 drops it.
 */
export function PluginImport({ on, onInstalled }: { on: (id: string) => boolean; onInstalled: (id: string) => void }) {
  const { t } = useTranslation(['userPlugins', 'common', 'settings']);
  const { perms, runtime } = useSettings();
  const qc = useQueryClient();
  const flip = usePluginFlip();
  const bridge = getBridge();
  const [staged, setStaged] = useState<Staged | null>(null);

  const check = async (pick: () => Promise<PickedHandle | null>) => {
    try {
      const handle = await pick();
      if (!handle) return;
      setStaged(await post<Staged>('/plugins/install', { path: handle }));
    } catch (e) {
      toast(t('import.failed', { reason: errText(e) }), { severity: 'danger' });
    }
  };
  const decide = async (confirm: boolean) => {
    if (!staged) return;
    const { token, preview } = staged;
    setStaged(null);
    try {
      await post(`/plugins/install/${seg(token)}`, { confirm });
      if (!confirm) return;
      const off = unmetOf(preview, on);
      if (off.length) flip(off[0]!, true, off.slice(1));
      await qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
      toast(t('install.done', { name: localized(preview.name) }), { severity: 'success' });
      onInstalled(preview.id);
    } catch (e) {
      toast(t('install.failed', { reason: errText(e) }), { severity: 'danger' });
    }
  };

  const p = staged?.preview;
  const off = p ? unmetOf(p, on) : [];
  const perm = p
    ? p.permissions.flatMap((kind) => {
        const row = perms.find((r) => r.kind === kind);
        return row && row.state !== 'unsupported' ? [row.state === 'granted' ? `${row.label} ✓` : row.label] : [];
      })
    : [];
  return (
    <>
      <Btn size="sm" variant="secondary" onClick={() => void check(() => bridge.files.pickFile({ purpose: 'plugin_package' }))}>
        {t('import.key')}
      </Btn>
      {!bridge.capabilities.filesOrFolderPicker && (
        <Btn size="sm" variant="secondary" onClick={() => void check(() => bridge.files.pickFolder({ purpose: 'plugin_folder' }))}>
          {t('import.folder')}
        </Btn>
      )}
      <Pop
        open={p != null}
        title={p ? t('install.title', { name: localized(p.name) }) : ''}
        keepOnScrim
        width={400}
        onClose={() => void decide(false)}
        actions={
          <>
            <Btn variant="secondary" minWidth={132} tail="close" onClick={() => void decide(false)}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn variant="primary" minWidth={132} onClick={() => void decide(true)}>
              {off.length ? t('install.confirmWith', { names: off.map((id) => nameOf(id)).join(t('listSep')) }) : t('install.confirm')}
            </Btn>
          </>
        }
      >
        {p && (
          <KV
            look="pop"
            items={[
              { key: t('install.from'), value: [t('install.file'), p.author, p.version].filter(Boolean).join(' · ') },
              { key: t('install.needs'), value: p.requires.map((r) => { const id = r.split('|').find(on) ?? r.split('|')[0]!; return `${nameOf(id)} ${on(id) ? '✓' : '!'}`; }).join('　') },
              { key: t('install.perm'), value: perm.length ? perm.join('　') : t('install.permNone') },
              { key: t('install.sends'), value: p.outbound.filter((k) => k !== 'kernel' || p.outbound.length === 1).map((k) => t(`outbound.${k as 'kernel'}`)).join(t('listSep')) },
              { key: t('install.cost'), value: costText(p.cost, runtime) },
              { key: t('install.where'), value: t('install.whereValue') },
            ]}
          />
        )}
      </Pop>
    </>
  );
}

/** The built-ins it needs that are off: of each `a|b`, the first. */
const unmetOf = (p: UserPlugin, on: (id: string) => boolean): PluginId[] =>
  unmet(p.requires, on).map((r) => r.split('|')[0] as PluginId);
