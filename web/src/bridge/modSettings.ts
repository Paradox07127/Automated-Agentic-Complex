// `avatar.modSettings.*` types, re-exported by protocol.ts.

/** One appearance's switches: switch id → value, an integer 0–255. */
export type ModSettingValues = Record<string, number>;

/** A switch the avatar did not take as sent: `defaulted` draws the table's default, `unsupported` has no such switch in the table. */
export interface ModSettingAdjusted {
  id: string;
  reason: 'defaulted' | 'unsupported';
}

/** `avatar.modSettings.set`: the appearance's whole set; a switch left out takes the table's default. */
interface ModSettingsRequest {
  character: string;
  appearance: string;
  values: ModSettingValues;
}

/** Every switch's value as drawn, and the ones not taken as sent. */
interface ModSettingsReply {
  values: ModSettingValues;
  adjusted: ModSettingAdjusted[];
}

/** The character's stored values as config.json `mod_settings` keeps them: appearance → values. */
interface ModSettingsStored {
  appearances: Record<string, ModSettingValues>;
}

/** Main surface only. */
export interface ModSettingsOps {
  get(r: { character: string }): Promise<ModSettingsStored>;
  /** Sends the set to the avatar and stores the values it took as the user's; rejects with `failed` and stores nothing when it did not take them. */
  set(r: ModSettingsRequest): Promise<ModSettingsReply>;
}
