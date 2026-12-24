import { explain } from '../../domain/errorText';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

const OWN = labelTable(['invalid_text', 'unknown_character'] as const, (id) => i18next.t(`memory:errors.${id}`));

/** Why a read or write of the memory page failed. */
export const errorText = (e: unknown): string => explain(e, OWN).text;
