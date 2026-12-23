import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { getBridge, type BridgeError, type HotkeyCheck } from '../../../bridge';
import { hotkeyInvalidText, hotkeyText, inputSwitchClashText, keyText, pttDescText, shellPlatform } from '../../../bridge/platformText';
import { pluginKey } from '../../../shell/plugins';
import { useSettings } from '../ctx';
import { Btn, Kbd, useCompact } from '../../../ui';
import { FeatureJumpRow } from '../FeatureJumpRow';
import { KeyCell } from '../kit';
import { cardOf, labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** Rows in schema order; the combos themselves come from settings.read() and the schema defaults. */
const HOTKEYS: Array<{ id: string; desc: () => string }> = [
  { id: 'hk_ptt', desc: () => pttDescText() },
  { id: 'hk_talk', desc: () => i18next.t('settings:rowDesc.hk_talk') },
  { id: 'hk_quick', desc: () => i18next.t('settings:rowDesc.hk_quick') },
  { id: 'hk_look', desc: () => i18next.t('settings:rowDesc.hk_look') },
  { id: 'hk_hide', desc: () => i18next.t('settings:rowDesc.hk_hide') },
  { id: 'hk_pass', desc: () => i18next.t('settings:rowDesc.hk_pass') },
  { id: 'hk_wheel', desc: () => i18next.t('settings:rowDesc.hk_wheel') },
  { id: 'hk_sel', desc: () => i18next.t('settingsGroups:keys.desc.sel') },
];

/** ⌃Space also switches the input method on macOS and in Windows' Chinese input methods; the shell cannot tell, so the row says so. */
const INPUT_SWITCH = '⌃Space';
const INPUT_SWITCH_FIX = '⌃⌥Space';

/**
 * Main-window page keys in sidebar order, the same as each page's route.ts hotkey and the native menu (a test keeps them equal).
 * Not read from shell/registry: that module imports this page, so the import would be circular.
 */
export const PAGE_KEYS = [
  ['home', 'home', '⌘0'],
  ['overview', 'dailyReport', '⌘1'],
  ['chat', 'chat', '⌘2'],
  ['memory', 'memory', '⌘3'],
  ['character', 'operator', '⌘4'],
  ['tasks', 'tasks', '⌘5'],
  ['features', 'features', '⌘6'],
  ['settings', 'settings', '⌘,'],
] as const;

/** The main window's fixed keys by row id; the guide's and the manual's `{key:…}` read them from here. */
export const FIXED_KEYS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(PAGE_KEYS.map(([id, , key]) => [`hk_page_${id}`, key])),
  hk_cmdk: '⌘K',
  hk_new: '⌘N',
  hk_find: '⌘F',
  hk_esc: 'Esc',
};

/** The main window's fixed keys as [row id, what it does, key]. */
function mainKeys(): Array<[id: string, title: string, key: string]> {
  return [
    ...PAGE_KEYS.map(([id, name]): [string, string, string] => [`hk_page_${id}`, i18next.t(`common:nav.${name}`), FIXED_KEYS[`hk_page_${id}`]!]),
    ['hk_cmdk', labelOf('hk_cmdk'), FIXED_KEYS.hk_cmdk!],
    // ⌘N opens the tasks page's editor; the row shows while personal_agent is on.
    ['hk_new', i18next.t('common:actions.assignTask'), FIXED_KEYS.hk_new!],
    ['hk_find', i18next.t('settingsGroups:keys.findSettings'), FIXED_KEYS.hk_find!],
    ['hk_esc', i18next.t('settingsGroups:keys.backHome'), FIXED_KEYS.hk_esc!],
  ];
}

/** A combo as key caps: each modifier its own cap, the key after them one cap; Windows text splits on +. */
export function capsOf(text: string): string[] {
  if (text.includes('+')) return text.split('+').map((k) => k.trim()).filter(Boolean);
  const m = /^([⌃⌥⇧⌘]*)(.*)$/u.exec(text.replace(/\s+/g, ''));
  return [...Array.from(m?.[1] ?? ''), ...(m?.[2] ? [m[2]] : [])];
}

/** Records global keys through the native bridge, checks, then saves them; one key records at a time. */
export function useHotkeyRecorder() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model } = useSettings();
  const bridge = getBridge();
  const [recording, setRecording] = useState<string | null>(null);

  const check = async (id: string, combo: string): Promise<HotkeyCheck | null> => {
    try {
      return await bridge.settings.validateHotkey(id, combo);
    } catch (error) {
      const code = (error as BridgeError | null)?.code;
      // The shell refuses ⌘, the Win key on Windows, with the same code as a combo missing a modifier.
      const message = code !== 'invalid_hotkey' ? t('keys.cantCheck')
        : shellPlatform() === 'windows' && combo.includes('⌘') ? t('keys.invalidWinKey', { combo: hotkeyText(combo) })
        : hotkeyInvalidText(combo);
      model.notify({ message, severity: 'warning', persistent: true });
      return null;
    }
  };
  const use = async (id: string, label: string, combo: string) => {
    // A global key would take the combo from the main window too; the shell checks only the global keys.
    const page = mainKeys().find(([, , key]) => keyText(key) === hotkeyText(combo));
    if (page) return model.notify({ message: t('keys.taken', { combo: hotkeyText(combo), other: page[1], label }), severity: 'warning', persistent: true });
    const r = await check(id, combo);
    if (!r) return;
    if (!r.ok) return model.notify({ message: t('keys.taken', { combo: hotkeyText(combo), other: r.conflictWith, label }), severity: 'warning', persistent: true });
    model.set(id, combo);
  };
  const record = async (id: string, label: string) => {
    setRecording(id);
    try {
      const combo = await bridge.settings.recordHotkey(id);
      if (!combo) return model.notify({ message: t('keys.noKey', { label }) });
      await use(id, label, combo);
    } catch {
      model.notify({ message: t('keys.cantRecord', { label }), severity: 'warning', persistent: true });
    } finally {
      setRecording(null);
    }
  };
  return { recording, use, record };
}

export type HotkeyRecorder = ReturnType<typeof useHotkeyRecorder>;

/** One global key's row: its combo as caps, 更改, 清除, and the input-method fix for ⌃Space. */
export function HotkeyRow({ id, rec }: { id: string; rec: HotkeyRecorder }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, caps, native, goRow } = useSettings();
  const { recording, use, record } = rec;
  const noHotkeys = !caps.hotkeys;
  const h = HOTKEYS.find((k) => k.id === id)!;
  const label = labelOf(h.id);
  const desc = h.desc();
  const saved = model.value(h.id);
  const combo = typeof saved === 'string' ? saved : String(native?.rows[h.id]?.default ?? '—');
  const status = native?.statuses[h.id];
  const clash = combo === INPUT_SWITCH;
  // "" is no hot key: the shell registers nothing for it.
  const unset = combo === '';
  // Only the shell's status names the refused key (a refused key reads as none); it marks one refused for want of Input Monitoring.
  const noListen = native?.statusActions?.[h.id]?.includes('open_permissions') === true;
  const why = noListen ? t('keys.noInputMonitoring') : null;
  // 27 px like the settings row's other inline keys; the narrow column's own default (xs) where the row is compact.
  const key = useCompact() ? undefined : 'sm';
  return (
    <SetRow
      id={h.id}
      title={label}
      // The subtitle stays in view where the page moves descriptions to its foot line.
      subtitle={why ? <Btn variant="link" onClick={() => goRow('inputMonitoring')}>{why}</Btn> : status ? <span className={styles.st} data-tone="bad" title={hotkeyText(status)}>{hotkeyText(status)}</span> : undefined}
      desc={clash ? inputSwitchClashText() : hotkeyText(desc)}
      descTone={clash ? 'bad' : undefined}
      control={
        <>
          <KeyCell keys={unset ? undefined : capsOf(hotkeyText(combo))} none={unset} warn={clash} recording={recording === h.id} />
          {clash && (
            <Btn size={key} disabled={ro || recording !== null} onClick={() => void use(h.id, label, INPUT_SWITCH_FIX)}>
              {t('keys.useFix', { combo: hotkeyText(INPUT_SWITCH_FIX) })}
            </Btn>
          )}
          <Btn
            size={key}
            loading={recording === h.id}
            disabled={ro || noHotkeys || (recording !== null && recording !== h.id)}
            disabledReason={recording ? t('keys.recording') : noHotkeys ? t('keys.noHotkeysShort') : t('keys.readOnly')}
            onClick={() => void record(h.id, label)}
          >
            {t('keys.change')}
          </Btn>
          {!unset && (
            <Btn size={key} disabled={ro || recording !== null} onClick={() => model.set(h.id, '')}>
              {t('common:actions.clear')}
            </Btn>
          )}
        </>
      }
    />
  );
}

/** 按键: the global keys a plug-in does not own, a jump to 功能 for each plug-in's own, then the fixed main-window keys. */
export function KeysGroup() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { caps, native, goRow } = useSettings();
  const shown = useRowShown();
  const rec = useHotkeyRecorder();
  const noHotkeys = !caps.hotkeys;
  const fixed = mainKeys();
  // A plug-in's key the shell refused for want of Input Monitoring, said on its jump as HotkeyRow says it.
  const noListen = (owner: string) => HOTKEYS.some((k) => cardOf(k.id) === owner && native?.statusActions?.[k.id]?.includes('open_permissions') === true);

  return (
    <>
      <SetSection title={t('keys.globalSection')} info={t('keys.globalInfo')}>
        {noHotkeys && <p className={styles.note}>{t('keys.noHotkeys')}</p>}
        {HOTKEYS.map((h, i) => {
          const owner = cardOf(h.id);
          if (!owner) return <HotkeyRow key={h.id} id={h.id} rec={rec} />;
          // A plug-in's keys are set in its details on 功能: one jump where its first key was.
          if (HOTKEYS.slice(0, i).some((k) => cardOf(k.id) === owner)) return null;
          return (
            <FeatureJumpRow
              key={h.id}
              plugin={owner}
              title={i18next.t('settings:featureBoard.jump.keys', { name: labelOf(pluginKey(owner)) })}
              subtitle={noListen(owner) ? <Btn variant="link" onClick={() => goRow('inputMonitoring')}>{t('keys.noInputMonitoring')}</Btn> : undefined}
            />
          );
        })}
      </SetSection>

      <SetSection title={t('keys.mainSection')} right={t('keys.fixed')}>
        <Slab id="hk_main" variant="plate" label={t('keys.mainLabel')}>
          <div className={styles.fixedKeys}>
            {fixed
              .filter(([id]) => shown(id))
              .map(([id, title, key]) => (
                <span key={id} id={`set-${id}`} data-row={id}>
                  <Kbd variant="bar" items={[{ keys: capsOf(keyText(key)), label: title }]} />
                </span>
              ))}
            <Kbd variant="bar" items={[{ keys: ['Q', 'E'], label: t('keys.switchGroup') }]} />
          </div>
        </Slab>
      </SetSection>
    </>
  );
}
