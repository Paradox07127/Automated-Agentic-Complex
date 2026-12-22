import { BRIDGE_REFUSED, isConflict } from '../../bridge/agentd';
import { callErrorText } from '../../domain/errorText';
import i18next from '../../i18n';

const reasons = (): Readonly<Record<string, string>> => ({
  no_memory: i18next.t('memory:errors.no_memory'),
  unknown_fact: i18next.t('memory:errors.unknown_fact'),
  invalid_text: i18next.t('memory:errors.invalid_text'),
  invalid_kind: i18next.t('memory:errors.invalid_kind'),
  invalid_owner: i18next.t('memory:errors.invalid_owner'),
  unknown_character: i18next.t('memory:errors.unknown_character'),
  no_episodes: i18next.t('memory:errors.no_episodes'),
  unknown_episode: i18next.t('memory:errors.unknown_episode'),
  invalid_title: i18next.t('memory:errors.invalid_title'),
  invalid_description: i18next.t('memory:errors.invalid_description'),
  page_text_off: i18next.t('memory:errors.page_text_off'),
  source_permission_revoked: i18next.t('memory:errors.source_permission_revoked'),
  evidence_expired: i18next.t('memory:errors.evidence_expired'),
  task_understanding_unavailable: i18next.t('memory:errors.task_understanding_unavailable'),
  no_attention: i18next.t('memory:errors.no_attention'),
});

/** One short line for a failed request; never the raw JSON. */
export const errorText = (e: unknown): string =>
  callErrorText(e, {
    codes: reasons(),
    isConflict,
    bridgeRefused: BRIDGE_REFUSED,
    bridgeRefusedText: i18next.t('memory:errors.bridgeRefused'),
  });
