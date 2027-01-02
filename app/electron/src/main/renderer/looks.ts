// Her look: what the renderer reports goes into state.json and config.json, a remembered look that differs at hello is
// sent once, and the bridge ops wait for the renderer's reply.
import { i18n } from '../../common/i18n.ts';
import type { AgentdApi } from '../../common/c6.ts';
import type { WornModel } from '../../common/config.ts';
import {
  type AppearanceOption, type ModReceipt, type ModValues, modValues, storedModSettings, settingRows, withModSettings, modArgument,
} from '../../common/looks.ts';
import { savedAppearance, savedHiddenLayers, WEAPON } from '../../common/placement.ts';
import { agentdSwitchPorts, type SwitchPorts } from '../../common/switch.ts';
import { configStore } from '../config-store.ts';
import { recordError } from '../log.ts';
import { forgetAppearance, lastCharacter, readState, saveHiddenLayers, saveLastAppearance, saveLastCharacter } from '../placement/store.ts';
import { ActionFailure, type HostLink, type LinkEvent, type Remembered } from './link.ts';

type LooksLink = Pick<HostLink, 'on' | 'currentCharacter' | 'currentAppearance' | 'appearances' | 'layers' | 'hiddenLayers'
  | 'appearanceSwitching' | 'layersSwitching' | 'sendSetAppearance' | 'sendSetLayers' | 'setModSettings'>;

const failed = (text: string) => new ActionFailure('failed', text);
/** What the user reads for the code `reason` of a look or a split that failed. */
const said = (reason: string | null) => i18n.t(reason === 'connection_lost' ? 'appMain:shared.disconnected'
  : reason === 'timeout' ? 'appMain:shared.timeout' : 'appMain:looks.loadFailed');

export function lastAppearance(supportDir: string, character: string): string | null {
  return savedAppearance(readState(supportDir), character);
}

/** Null when none is remembered (all shown). */
function hiddenLayers(supportDir: string, character: string): string[] | null {
  return savedHiddenLayers(readState(supportDir), character);
}

/** What the host link sends of a character's remembered look, read at each use. */
export function rememberedLooks(supportDir: string, configPath: string): Remembered {
  return {
    hiddenLayers: (character) => hiddenLayers(supportDir, character),
    modSettings: (character) => storedModSettings(configStore.read(configPath) ?? {}, character),
    switches: () => settingRows(configStore.read(configPath) ?? {}),
  };
}

/** The character switch's ports over the host link, the support dir and agentd's HTTP API. */
export function linkSwitchPorts(o: {
  link: Pick<HostLink, 'sendSetCharacter' | 'sendPrepareCharacter' | 'leave'>; supportDir: string;
  agentd: Pick<AgentdApi, 'json'> | null;
  agentdRunning(): boolean; restartAvatar(id: string): void; restartAgentd(): void; passOver: SwitchPorts['passOver'];
  renderable(id: string): boolean; known(id: string): boolean; log(line: string): void;
}): SwitchPorts {
  const agentd = agentdSwitchPorts(o.agentd ?? { json: async () => { throw new Error(i18n.t('appCommon:look.offline')); } });
  return {
    ...agentd, agentdRunning: o.agentdRunning, restartAgentd: o.restartAgentd, passOver: o.passOver,
    restartAvatar: (id) => {
      if (!o.renderable(id)) o.link.leave();
      o.restartAvatar(id);
    },
    renderable: o.renderable, known: o.known,
    setCharacter: (id, reload) => o.link.sendSetCharacter(id, lastAppearance(o.supportDir, id), reload),
    prepareCharacter: (id) => o.link.sendPrepareCharacter(id, id === null ? null : lastAppearance(o.supportDir, id)),
    persist: (id) => {
      saveLastCharacter(o.supportDir, id);
      return lastCharacter(o.supportDir) === id;
    },
    remembered: () => lastCharacter(o.supportDir) ?? null,
    log: (line) => o.log(`AVATAR ${line}`),
    record: (e) => recordError(o.supportDir, e),
  };
}

export interface LooksOptions {
  link: LooksLink;
  supportDir: string;
  configPath: string;
  /** The models of the user's that `character` wears as looks. */
  worn(character: string): WornModel[];
  /** The looks of her own package, which the renderer does not list while she wears a model. */
  own(character: string): AppearanceOption[];
  /** She loads the package of her remembered look; returns once she shows one. */
  reload(): Promise<void>;
  /** The saved switches changed away from the pages. */
  turned(): void;
  /** An import holds her. */
  held(): boolean;
  log(line: string): void;
}

export class AvatarLooks {
  private readonly o: LooksOptions;
  private unsubscribe: (() => void) | null = null;

  constructor(options: LooksOptions) {
    this.o = options;
  }

  start(): void {
    this.unsubscribe ??= this.o.link.on((e) => this.event(e));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private event(e: LinkEvent): void {
    const { link, supportDir } = this.o;
    if (e.kind === 'appearance') {
      const a = e.event;
      if (a.kind === 'list') {
        const remembered = lastAppearance(supportDir, a.character), has = a.options.some((x) => x.id === remembered);
        if (a.atHello && remembered !== null && remembered !== a.current && has) {
          this.o.log(`AVATAR hello appearance=${a.current ?? '-'} differs from remembered ${remembered}`);
          void link.sendSetAppearance(remembered);
        } else if (a.current !== null && (remembered === null || has)) {  // one her package lacks waits for a version that has it
          saveLastAppearance(supportDir, a.character, a.current);
        }
      } else if (a.kind === 'changed' && link.currentCharacter !== null) {
        saveLastAppearance(supportDir, link.currentCharacter, a.id);
      } else if (a.kind === 'failed') {
        this.o.log(`AVATAR appearance switch to ${a.id} failed: ${a.reason}`);
      }
      return;
    }
    if (e.kind === 'modSettings') {
      const { character, appearance, values } = e.event;
      configStore.update(this.o.configPath, (doc) => {
        const stored = storedModSettings(doc, character);
        return withModSettings(doc, character, { ...stored, [appearance]: { ...stored[appearance], ...values } });
      });
      this.o.turned();
      return;
    }
    if (e.kind !== 'layers') return;
    const l = e.event;
    if (l.kind === 'list') {
      if (l.layers.length === 0) return;
      const saved = hiddenLayers(supportDir, l.character);
      if (saved !== null) {
        const remembered = l.layers.map((x) => x.id).filter((id) => saved.includes(id));
        if (remembered.length !== l.hidden.length || !remembered.every((id) => l.hidden.includes(id))) {
          this.o.log(`AVATAR layers hidden=${l.hidden.join(',')} differ from remembered ${remembered.join(',')}`);
          void link.sendSetLayers(remembered);
          return;
        }
      }
      saveHiddenLayers(supportDir, l.character, l.hidden);
    } else if (l.kind === 'changed' && link.currentCharacter !== null) {
      saveHiddenLayers(supportDir, link.currentCharacter, l.hidden);
    } else if (l.kind === 'failed') {
      this.o.log(`AVATAR layers change to hidden=${l.hidden.join(',')} failed: ${l.reason}`);
    }
  }

  /** Returns once the current character wears `id`; throws when she does not. */
  async setAppearance(id: string): Promise<void> {
    const link = this.o.link, character = link.currentCharacter, models = character === null ? [] : this.o.worn(character);
    const isModel = (look: string | null) => models.some((m) => m.id === look), inModel = isModel(link.currentAppearance);
    if (character === null || !isModel(id) && !(inModel ? this.o.own(character) : link.appearances).some((a) => a.id === id)) throw failed(i18n.t('appMain:looks.noAppearance'));
    // She may wear it only in place of a remembered one her package lacks.
    if (link.currentAppearance === id) return saveLastAppearance(this.o.supportDir, character, id);
    if (link.appearanceSwitching) throw failed(i18n.t('appMain:looks.appearanceBusy'));
    if (inModel || isModel(id)) return this.changePackage(character, id);
    const reason = await link.sendSetAppearance(id);
    if (link.currentCharacter !== character || link.currentAppearance !== id) throw failed(i18n.t('appMain:looks.appearanceFailed', { reason: said(reason) }));
  }

  /** From or to a model: another package, so she loads it as after an import. */
  private async changePackage(character: string, id: string): Promise<void> {
    const { link, supportDir } = this.o, before = lastAppearance(supportDir, character);
    if (this.o.held()) throw failed(i18n.t('appMain:looks.appearanceBusy'));
    saveLastAppearance(supportDir, character, id);
    await this.o.reload();
    if (link.currentCharacter === character && link.currentAppearance === id) return;
    if (lastAppearance(supportDir, character) === id) {
      if (before === null) forgetAppearance(supportDir, character);
      else saveLastAppearance(supportDir, character, before);
    }
    throw failed(i18n.t('appMain:looks.appearanceFailed', { reason: said(null) }));
  }

  /** Shows or hides the weapon some motions put in her hands; returns once she reports it, and a failure leaves it as it was. */
  async setWeapon(shown: boolean): Promise<void> {
    const link = this.o.link, character = link.currentCharacter;
    if (character === null || !link.layers.some((l) => l.id === WEAPON)) throw failed(i18n.t('appMain:looks.noWeapon'));
    const done = () => link.hiddenLayers.includes(WEAPON) !== shown;
    if (done()) return;
    if (link.layersSwitching) throw failed(i18n.t('appMain:looks.weaponBusy'));
    const reason = await link.sendSetLayers(shown ? [] : [WEAPON]);
    if (link.currentCharacter !== character || !done()) throw failed(i18n.t('appMain:looks.weaponFailed', { reason: said(reason) }));
  }

  modSettings(character: string): Record<string, ModValues> {
    return storedModSettings(configStore.read(this.o.configPath) ?? {}, character);
  }

  /** Sends one appearance's whole set and stores what she reports drawing. A stored choice that `values` leaves out, as her package
   *  lacks it for now, stays as it was, as long as the character's sets still fit one line. */
  async saveModSettings(character: string, appearance: string, values: ModValues): Promise<ModReceipt> {
    const receipt = await this.o.link.setModSettings(character, appearance, values);
    configStore.update(this.o.configPath, (doc) => {
      const stored = storedModSettings(doc, receipt.character), sets = (set: ModValues) => ({ ...stored, [receipt.appearance]: set });
      let set = receipt.values;
      if (modArgument(sets(set)) === null) throw failed(i18n.t('appCommon:onboarding.notSaved'));
      for (const [id, value] of Object.entries(stored[receipt.appearance] ?? {})) {
        const more = { ...set, [id]: value };
        if (!(id in values) && modValues(more) !== null && modArgument(sets(more)) !== null) set = more;
      }
      return withModSettings(doc, receipt.character, sets(set));
    });
    return receipt;
  }
}
