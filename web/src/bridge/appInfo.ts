// `app.info`: the app's build.

/** An error report as it went out. */
export interface SentReport { at: string; report: object }

export interface AppInfo {
  version: string;
  /** The packaged build, `<version>-<build>` in its release's tag; empty in a dev run. */
  build: string;
  buildGit: string;
  os: string;
  cores: number;
  /** The coding-tool hook installer steps: dry run, then install; empty when this build gives none. */
  hookInstallSteps: Array<{ label: string; command: string; terminal: boolean }>;
}
