// `app.info`: the app's build and where its web files and agentd come from.
export interface AppInfo {
  version: string;
  /** The packaged build, `<version>-<build>` in its release's tag; empty in a dev run. */
  build: string;
  buildGit: string;
  os: string;
  cores: number;
  /** `dev`: the web files, routes.json and agentd come from config.json `dev_resources`, not the app. */
  source: 'bundle' | 'dev';
  /** The dev deployment's dev-receipt.json; empty and false with `bundle`. */
  devCommit: string;
  devDirty: boolean;
  /** The coding-tool hook installer steps: dry run, then install; empty when this build gives none. */
  hookInstallSteps: Array<{ label: string; command: string; terminal: boolean }>;
}
