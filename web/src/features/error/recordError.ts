import { BRIDGE_REFUSED, isConflict } from '../../bridge/agentd';
import { callErrorText } from '../../domain/errorText';

/** `tables`: a page with words of its own puts them before the memory page's. */
export const errorText = (e: unknown, tables: readonly string[] = ['memory:errors']): string => callErrorText(e, { tables, isConflict, bridgeRefused: BRIDGE_REFUSED });
