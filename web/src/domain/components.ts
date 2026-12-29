// What a component, its size and the reasons of its download are called, apart from 组件's rows so the desktop's downloads window does not load them.
import { CARD_TABLE, MOTION_WEIGHTS, SERVICE_COMPONENT, VOICE_ENGINE } from '../../../protocol/ui-bridge/components.mts';
import i18next, { tKey } from '../i18n';

const MB = 1024 ** 2;
export const sizeText = (bytes: number) => (bytes < 1000 * MB ? `${bytes && Math.max(1, Math.round(bytes / MB))} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`);

/** A reason's words; `info`, for the row's ⓘ, keeps what the words leave out. */
export interface Reason { text: string; info?: string }
export const reasonText = (of: 'jobReason' | 'brokenReason' | 'indexReason', reason: string): Reason => {
  const own = `settingsGroups:components.${of}.${reason}`;
  if (/^\w+$/.test(reason) && i18next.exists(own)) return { text: tKey(own) };
  if (reason.startsWith('revoked:')) return { text: i18next.t('settingsGroups:components.revoked', { reason: reason.slice(8) }) };
  if (reason.startsWith('manifest:')) return { text: i18next.t('settingsGroups:components.manifestMismatch', { detail: reason.slice(9) }) };
  // store.py: `error:` and the class of an exception the install did not expect.
  const text = reason.startsWith('error:') ? i18next.t('settingsGroups:components.jobReason.error') : i18next.t('settingsGroups:components.reasonUnknown');
  return { text, info: i18next.t('settingsGroups:components.reasonInfo', { detail: reason.replace(/^error:/, '') }) };
};

/** The downloads window's row of the Breeze engine, whose component has the id of its voice model. */
export const BREEZE_ENGINE = 'voice.breeze-engine';

/** The components named in the page's language; the index's title names the rest. */
const NAMES: Readonly<Record<string, 'harnessPi' | 'voiceBreeze' | 'voiceGsv' | 'serviceMotion' | 'motionHymotion' | 'motionHymotionLite' | 'serviceMocap' | 'cardTable'>> = { 'harness.pi': 'harnessPi', [BREEZE_ENGINE]: 'voiceBreeze', [VOICE_ENGINE]: 'voiceGsv', [SERVICE_COMPONENT.motion]: 'serviceMotion', [MOTION_WEIGHTS.hymotion]: 'motionHymotion', [MOTION_WEIGHTS['hymotion-lite']]: 'motionHymotionLite', [SERVICE_COMPONENT.mocap]: 'serviceMocap', [CARD_TABLE]: 'cardTable' };
export const nameOf = (id: string) => (Object.hasOwn(NAMES, id) ? i18next.t(`settingsGroups:components.names.${NAMES[id]!}`) : undefined);
