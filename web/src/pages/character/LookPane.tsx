import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge, type CharacterAppearance, type CharacterLayer, type ImportState } from '../../bridge';
import { AgentdCallError } from '../../bridge/agentd';
import { Btn, Dialog, ErrBar, Fold, Icon, SecHead, SRow, Switch } from '../../ui';
import { DarkRow, LoadBar, MicroLabel } from '../../ui/game';
import { useAppTheme } from './useAppTheme';
import { useCompact } from './compact';
import type { Toast } from '../../shell/feedback';
import { outfitImportWarning } from './labels';
import { readModSettings, type ModSettingRow } from './modSettingsTable';
import { ModSettings } from './ModSettings';
import { importStageLabel } from '../../features/character/useImportState';
import type { OutfitImport } from './useOutfitImport';
import imp from './LookImport.module.css';
import styles from './LookPane.module.css';
import rowStyles from './SettingRows.module.css';

export type LookTab = 'look' | 'show' | 'mod' | 'import';

export interface LookPaneProps {
  tab: LookTab;
  character: string;
  appearances: CharacterAppearance[];
  lookId: string;
  /** Puts an appearance on her. */
  onWear: (l: CharacterAppearance) => void;
  layers: CharacterLayer[];
  onLayer: (id: string, on: boolean, name: string) => void;
  /** Shows every layer again. */
  onShowAll: () => void;
  /** The current appearance's mod switches; absent when it has no table. */
  mods: ModSettingRow[] | undefined;
  /** The switch table changed on disk since install (agentd's 409): no appearance has a 模组设置 tab. */
  modsUnreadable: boolean;
  /** The switch table could not be read for another reason: 模组设置 says only that. */
  modsFailed: boolean;
  /** Why it is read only (角色未运行, 切换中); null when it is not. */
  ro: string | null;
  outfit: OutfitImport;
  importing: ImportState;
  toast: Toast;
  /** 「导入外观…」 beside the 外观 list's title: opens the 导入 pane. */
  onImport?: () => void;
}

type ModLooks = Readonly<Record<string, ModSettingRow[]>>;

const NONE: ModLooks = {};

const switchesOf = (character: string) =>
  readModSettings(character).then((t): ModLooks => Object.fromEntries(Object.entries(t.appearances).filter(([, a]) => a.settings.length > 0).map(([id, a]) => [id, a.settings])));

/** agentd answers 409 when an installed file changed since install. */
const changedOnDisk = (e: unknown) => e instanceof AgentdCallError && e.status === 409;

/**
 * The mod switches of `character`'s appearances that have any, read once per character from the first time `on`; `reload` reads them again (after an import).
 * `unreadable` is true while the last read met a table changed on disk; `failed` while the last read failed otherwise, until a read lands.
 */
export function useModTable(character: string, on: boolean): { looks: ModLooks; unreadable: boolean; failed: boolean; reload: () => Promise<ModLooks> } {
  const [read, setRead] = useState<{ character: string; looks: ModLooks; unreadable: boolean }>();
  // A failed read sets no `read`, so the next time `on` reads again.
  const [failedOf, setFailedOf] = useState<string | null>(null);
  // Only the latest read lands; an older one finishing later does not replace it.
  const last = useRef(0);
  const have = read?.character === character;
  const missed = (e: unknown) => (changedOnDisk(e) ? setRead({ character, looks: NONE, unreadable: true }) : setFailedOf(character));
  useEffect(() => {
    if (!on || !character || have) return;
    let live = true;
    const n = ++last.current;
    switchesOf(character).then(
      (looks) => live && n === last.current && setRead({ character, looks, unreadable: false }),
      (e: unknown) => live && n === last.current && missed(e),
    );
    return () => {
      live = false;
    };
  }, [character, on, have]);
  const reload = () => {
    const n = ++last.current;
    return switchesOf(character).then(
      (looks) => {
        if (n === last.current) setRead({ character, looks, unreadable: false });
        return looks;
      },
      (e: unknown) => {
        if (n === last.current) missed(e);
        throw e;
      },
    );
  };
  return { looks: have ? read.looks : NONE, unreadable: have && read.unreadable, failed: !have && failedOf === character, reload };
}

/** outfit_tool's stages, then the shell's reload. */
const STAGES = ['read', 'compose', 'write', 'publish', 'reload'];
const pad = (n: number) => String(n).padStart(2, '0');

/** The last import, right under the tabs: what it was, how many switches it has, and each warning in words until 收起提示. */
function Landed({ outfit, switches }: { outfit: OutfitImport; switches: number | undefined }) {
  const { t } = useTranslation('character');
  const l = outfit.landed;
  if (!l) return null;
  return (
    <>
      <div className={imp.landed} role="status">
        <span className={imp.landedTag}>
          {t('look.landed.tag')}
          <MicroLabel>{t('look.landed.micro')}</MicroLabel>
        </span>
        <span className={imp.landedTx}>
          <Trans t={t} i18nKey="look.landed.imported" values={{ name: l.name }} components={{ b: <b /> }} />
          {switches != null && <span className={imp.wide}>{t('look.landed.switches', { count: switches })}</span>}
          {l.warnings.length > 0 && (
            <>
              {' │ '}
              <b className={imp.amber}>{t('look.warnings', { count: l.warnings.length })}</b>
            </>
          )}
        </span>
        <Btn size="sm" onClick={outfit.dismiss}>
          {t('look.landed.dismiss')}
        </Btn>
      </div>
      {l.warnings.length > 0 && <Warns name={l.name} warnings={l.warnings} />}
    </>
  );
}

/** An import's warnings in words, numbered. */
function Warns({ name, warnings }: { name: string; warnings: string[] }) {
  const { t } = useTranslation('character');
  return (
    <ul className={imp.warns} aria-label={t('look.warnsOf', { name })}>
      {warnings.map((w, i) => (
        <li key={i}>
          <span className={imp.wix} aria-hidden="true">
            {pad(i + 1)}
          </span>
          <span>{outfitImportWarning(w)}</span>
        </li>
      ))}
    </ul>
  );
}

/** 外观的四个页签：外观（换外观、删除导入的）、显示（服装分层）、模组设置、导入（外观模组）；一按就换，亮起的是她现在的样子。 */
export function LookPane(p: LookPaneProps) {
  const { t } = useTranslation(['character', 'common']);
  const { outfit, importing } = p;
  const compact = useCompact();
  // Rows on the window's theme, as the settings page draws them; the training room itself stays light; no theme set reads as the dark default.
  const theme = useAppTheme();
  const [removeLook, setRemoveLook] = useState<CharacterAppearance | null>(null);
  // An open 删除 belongs to the character it was opened on.
  const [removeOf, setRemoveOf] = useState(p.character);
  if (removeOf !== p.character) {
    setRemoveOf(p.character);
    setRemoveLook(null);
  }
  const [removingId, setRemovingId] = useState<string | null>(null);
  const outfitBusy = outfit.state === 'busy' || outfit.removing;
  // The landed banner goes on 模组设置 when she wears the new appearance and it has switches, else on 外观.
  const landedOnMod = p.mods != null && outfit.landed?.id === p.lookId;
  const hidden = p.layers.filter((l) => !l.visible).length;
  const keyOff = p.ro ?? (outfit.state === 'busy' ? null : outfitBusy ? t('look.removing') : importing.running ? t('look.otherImport') : null);
  const stage = STAGES.indexOf(importing.stage ?? '');
  const pct = Math.round(importing.fraction * 100);

  return (
    <section className={styles.look} aria-label={t('look.label')} data-g="bottomMenu" inert={p.ro != null || undefined} data-ro={p.ro != null || undefined}>
      {p.tab === 'look' && (
        <>
          {!landedOnMod && <Landed outfit={outfit} switches={undefined} />}
          {p.appearances.length > 0 && (
            <>
              <SecHead
                title={t('common:nav.appearance')}
                right={
                  p.onImport && (
                    <Btn variant="primary" icon="upload" onClick={p.onImport}>
                      {t('look.import')}
                    </Btn>
                  )
                }
              />
              <div className={styles.list} role="group" aria-label={t('common:nav.appearance')}>
                {p.appearances.map((l) => {
                  const worn = l.id === p.lookId;
                  const imported = l.kind === 'imported';
                  const sub = imported && p.modsUnreadable ? t('look.unreadable') : l.desc;
                  const removing = outfit.removing && removingId === l.id;
                  return (
                    <div key={l.id} className={styles.item} data-look={l.id} data-imported={imported || undefined}>
                      <DarkRow
                        compact={compact}
                        title={
                          <span className={styles.one}>
                            <span className={styles.nm}>
                              {l.name}
                              {imported && (
                                <span className={styles.modTag} data-on={worn || undefined}>
                                  MOD
                                </span>
                              )}
                            </span>
                            {sub && <span className={styles.em}>{sub}</span>}
                          </span>
                        }
                        selected={worn}
                        onPress={() => p.onWear(l)}
                        end={
                          <>
                            <i className={styles.bc} aria-hidden="true" />
                            {imported && (
                              <span className={styles.del}>
                                <Btn
                                  size="sm"
                                  disabled={outfitBusy || importing.running}
                                  disabledReason={outfit.removing ? t('look.removing') : t('heads.importing')}
                                  onClick={() => setRemoveLook(l)}
                                >
                                  {removing ? t('look.deleting') : t('look.delete')}
                                </Btn>
                              </span>
                            )}
                          </>
                        }
                      />
                      {imported && l.warnings && l.warnings.length > 0 && (
                        <Fold label={t('look.warnings', { count: l.warnings.length })}>
                          <Warns name={l.name} warnings={l.warnings} />
                        </Fold>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
      {p.tab === 'show' && (
        <>
          <SecHead
            title={t('look.layers')}
            right={
              <Btn size="sm" disabled={hidden === 0} disabledReason={t('look.allShown')} onClick={p.onShowAll}>
                {t('look.showAll')}
              </Btn>
            }
          />
          <div className={`${styles.list} ${styles.plate}`} data-theme={theme ?? 'dark'} role="group" aria-label={t('look.layers')}>
            {p.layers.map((l) => (
              <div key={l.id} data-layer={l.id}>
                <SRow id={`layer-${l.id}`} title={l.name} className={rowStyles.row} control={<Switch label={l.name} checked={l.visible} onChange={(on) => p.onLayer(l.id, on, l.name)} />} />
              </div>
            ))}
          </div>
        </>
      )}
      {p.tab === 'mod' && p.mods && (
        <>
          {landedOnMod && <Landed outfit={outfit} switches={p.mods.length} />}
          <ModSettings character={p.character} appearance={p.appearances.find((l) => l.id === p.lookId) ?? { id: p.lookId, name: p.lookId }} settings={p.mods} ro={p.ro} toast={p.toast} />
        </>
      )}
      {p.tab === 'mod' && !p.mods && p.modsFailed && <ErrBar message={t('look.modsFailed')} />}
      {p.tab === 'import' && (
        <>
          <SecHead title={t('look.importMod')} />
          {getBridge().capabilities.nativeFilePicker && (
            <div className={imp.drop}>
              <Btn variant="primary" icon="folder" disabled={outfit.state === 'busy' || keyOff != null} disabledReason={keyOff ?? t('heads.importing')} onClick={outfit.run}>
                {outfit.state === 'busy' || importing.kind === 'outfit' ? t('importPane.running') : t('look.pickFolder')}
              </Btn>
              <span className={imp.dropTx}>
                <b>{t('look.pickHint')}</b>
                <span>{t('look.pickNote')}</span>
              </span>
            </div>
          )}
          {importing.running && importing.kind === 'outfit' && (
            <div className={imp.prog} data-import-progress="">
              <div className={imp.progHd}>
                <Icon name="folder" size={16} />
                <span className={imp.fd}>{importing.title}</span>
                <MicroLabel>{stage < 0 ? t('common:status.preparing') : `${stage + 1} / ${STAGES.length}`}</MicroLabel>
                <span className={imp.pct} aria-hidden="true">
                  {pct}
                  <small>%</small>
                </span>
              </div>
              <ol className={imp.chain} aria-hidden="true">
                {STAGES.map((s, i) => (
                  <li key={s} data-state={i < stage ? 'done' : i === stage ? 'cur' : undefined}>
                    <i />
                    {importStageLabel(s)}
                  </li>
                ))}
              </ol>
              <LoadBar fraction={importing.fraction} name={importStageLabel(importing.stage)} tone="dark" bare />
              <div className={imp.ft}>
                <span>{t('look.pausePreview')}</span>
                <span>{t('look.reloadAfter')}</span>
              </div>
            </div>
          )}
        </>
      )}
      {removeLook && (
        <Dialog
          open
          danger
          title={t('look.removeTitle', { name: removeLook.name })}
          onClose={() => setRemoveLook(null)}
          footer={
            <>
              <Btn variant="secondary" onClick={() => setRemoveLook(null)}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn
                variant="danger"
                tail="del"
                onClick={() => {
                  setRemoveLook(null);
                  setRemovingId(removeLook.id);
                  outfit.remove(removeLook.id, removeLook.name);
                }}
              >
                {t('common:actions.delete')}
              </Btn>
            </>
          }
        >
          <p>{t('look.removeNote')}</p>
        </Dialog>
      )}
    </section>
  );
}
