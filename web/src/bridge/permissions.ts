// The system permissions the shell can report, request and open settings for.
import type { PermissionKind } from '../../../protocol/ui-bridge/shell.mts';

export type { DragGrantKind, PermissionKind } from '../../../protocol/ui-bridge/shell.mts';


export type PermissionState = 'granted' | 'denied' | 'notDetermined' | 'unsupported';

/** System settings panes the UI can open: every permission plus login items. */
export type SystemSettingsPane = PermissionKind | 'loginItems';
