// The system permissions the shell can report, request and open settings for.
export type PermissionKind =
  | 'accessibility'
  | 'screenRecording'
  | 'microphone'
  | 'automation'
  | 'browserAutomation'
  | 'inputMonitoring'
  | 'notifications';

/** The grants whose System Settings list takes a dragged app (`permissions.guide`). */
export type DragGrantKind = Extract<PermissionKind, 'accessibility' | 'screenRecording' | 'inputMonitoring'>;

export type PermissionState = 'granted' | 'denied' | 'notDetermined' | 'unsupported';

/** System settings panes the UI can open: every permission plus login items. */
export type SystemSettingsPane = PermissionKind | 'loginItems';
