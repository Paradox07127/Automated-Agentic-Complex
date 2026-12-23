// 生成文件，勿手改。来源 web-clips.json 与 .local/output/ui-reference/anim，运行本机工具 `gen_web_clips.py` 重新生成。

export interface GameKeyframe {
  offset: number;
  value: number | string;
  easing: string;
}

export type GameProperty = 'opacity' | 'translate' | 'scale' | 'rotate' | `--${string}`;

export interface GameTrack {
  /** `data-g` value of the element it drives. */
  key: string;
  property: GameProperty;
  keyframes: readonly GameKeyframe[];
}

export interface GameClip {
  /** ms */
  duration: number;
  loop: boolean;
  tracks: readonly GameTrack[];
}

export type GameClipId = "watchIn" | "watchOut" | "watchLoop" | "keyboardBtnHover" | "quickmenuIn" | "missionIn" | "missionOut" | "missionCellIn" | "missionTrackLoop" | "missionInfoIn" | "snsBasicIn" | "snsFriendIn" | "snsFriendOut" | "snsCellIn" | "snsCellSelectIn" | "snsDialogChange" | "snsEmptyIn" | "prtsOut" | "prtsCardHover" | "wikiGroupIn" | "wikiCellIn" | "wikiItemIn" | "settingIn" | "settingOut" | "settingChange" | "toggleToLeft" | "toggleToRight" | "charInfoIn" | "charInfoOut" | "charBasicIn" | "charBasicSwitch" | "charListIn" | "charMenuSelectIn" | "charMenuSelectOut" | "charRightIn" | "charRightOut" | "charGyroOut" | "charListNewIn" | "charListNewOut" | "charRowIn" | "guideMediaIn" | "guideMediaOut" | "popupIn" | "popupOut" | "toastIn" | "toastOut" | "tabSelectIn" | "tabSelectOut" | "mailIn" | "mailOut" | "mailContentIn" | "mailCellIn";

export const gameClips: Record<GameClipId, GameClip> = {
  watchIn: {
    duration: 750, loop: false,
    tracks: [
      { key: "activity", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "activity", property: "translate", keyframes: [
        { offset: 0, value: "8.75px 0px", easing: "linear" },
        { offset: 0.68889, value: "8.75px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "back", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "banner", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.57778, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.6, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62222, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.64444, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.66667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "banner", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25.5px", easing: "linear" },
        { offset: 0.55556, value: "0px 0px -25.5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "blueLine1", property: "opacity", keyframes: [
        { offset: 0, value: 0.1961, easing: "linear" },
        { offset: 0.51111, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.53333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55556, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.57778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.6, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62222, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine1", property: "scale", keyframes: [
        { offset: 0, value: "1 0", easing: "cubic-bezier(1, -0.01, 0.667, 1)" },
        { offset: 0.51111, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "blueLine2", property: "opacity", keyframes: [
        { offset: 0, value: 0.1961, easing: "linear" },
        { offset: 0.64444, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.66667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.68889, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.71111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine2", property: "scale", keyframes: [
        { offset: 0, value: "1 0", easing: "cubic-bezier(1, 0.018, 0.667, 1)" },
        { offset: 0.64444, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "blueLine3", property: "opacity", keyframes: [
        { offset: 0, value: 0.1961, easing: "linear" },
        { offset: 0.57778, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.6, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62222, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.64444, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.66667, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.68889, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine3", property: "scale", keyframes: [
        { offset: 0, value: "1 0", easing: "cubic-bezier(1, 0.038, 0.667, 1)" },
        { offset: 0.57778, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "blueRing", property: "rotate", keyframes: [
        { offset: 0, value: "-80deg", easing: "cubic-bezier(0.452, 0, 0.773, 0.35)" },
        { offset: 0.24444, value: "-62.152deg", easing: "cubic-bezier(0.537, 0.298, 0.749, 0.695)" },
        { offset: 0.35556, value: "-20.454deg", easing: "cubic-bezier(0.325, 1.186, 0.573, 0.97)" },
        { offset: 0.48889, value: "-3.895deg", easing: "cubic-bezier(0.338, 0.138, 0.849, 0.967)" },
        { offset: 0.97778, value: "0.156deg", easing: "cubic-bezier(0.333, 0.06, 0.667, 0.667)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "blueRing", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(0.663, -0.001, 0, 1)" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "blueRingImg", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.22222, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 0.102, easing: "linear" },
        { offset: 1, value: 0.102, easing: "linear" },
      ] },
      { key: "charInfo", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.68889, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.71111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "charInfo", property: "translate", keyframes: [
        { offset: 0, value: "9.75px 0px", easing: "linear" },
        { offset: 0.64444, value: "9.75px 0px", easing: "cubic-bezier(0.25, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "decoOut", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "decoOut", property: "rotate", keyframes: [
        { offset: 0, value: "10deg", easing: "cubic-bezier(0.456, 0.018, 0.932, 0.243)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "decoOut", property: "scale", keyframes: [
        { offset: 0, value: "0.5", easing: "linear" },
        { offset: 0.26667, value: "0.5", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "dots", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.77778, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "formation", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.71111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "formation", property: "translate", keyframes: [
        { offset: 0, value: "10.25px 0px", easing: "linear" },
        { offset: 0.73333, value: "10.25px 0px", easing: "cubic-bezier(0.248, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "gacha", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "gacha", property: "translate", keyframes: [
        { offset: 0, value: "12px 0.5px", easing: "linear" },
        { offset: 0.73333, value: "12px 0.5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "glowLeft", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0.6, easing: "linear" },
      ] },
      { key: "glowRight", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0.35, easing: "linear" },
      ] },
      { key: "group1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.71111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group1", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25px", easing: "linear" },
        { offset: 0.71111, value: "0px 0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group2", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25px", easing: "linear" },
        { offset: 0.73333, value: "0px 0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group3", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25px", easing: "linear" },
        { offset: 0.77778, value: "0px 0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group4", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group4", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25px", easing: "linear" },
        { offset: 0.82222, value: "0px 0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group5", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group5", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -25px", easing: "linear" },
        { offset: 0.82222, value: "0px 0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group6", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group7", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.88889, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group8", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.91111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.97778, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "group9", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.97778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "home", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "hudBar", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.68889, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.71111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "logo", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "logo", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -271.95px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "mainRing", property: "rotate", keyframes: [
        { offset: 0, value: "35deg", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "mainRing", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(1, 0, 0.332, 1)" },
        { offset: 0.88889, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "mainRingImg", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0.4, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 0.4, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 0.4, easing: "linear" },
        { offset: 1, value: 0.4, easing: "linear" },
      ] },
      { key: "map", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.73333, value: 0, easing: "steps(1, end)" },
        { offset: 0.75556, value: 1, easing: "steps(1, end)" },
        { offset: 0.77778, value: 0, easing: "steps(1, end)" },
        { offset: 0.8, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "mesh", property: "rotate", keyframes: [
        { offset: 0, value: "-5deg", easing: "cubic-bezier(0.216, 0.009, 0.783, 0.074)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "mesh", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.17778, value: "0", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.93333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "outRing", property: "rotate", keyframes: [
        { offset: 0, value: "8deg", easing: "cubic-bezier(0.665, 0.009, 0.893, 0.501)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "outRing", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.37778, value: "0", easing: "cubic-bezier(0.265, 0, 0.267, 1)" },
        { offset: 0.93333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "outRingImg", property: "opacity", keyframes: [
        { offset: 0, value: 0.8, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0.1961, easing: "linear" },
      ] },
      { key: "purchase", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.88889, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "purchase", property: "translate", keyframes: [
        { offset: 0, value: "12px 0.5px", easing: "linear" },
        { offset: 0.73333, value: "12px 0.5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "quit", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.97778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techline1", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techline2", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techline3", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techline4", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techlineYellowL", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techlineYellowL", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.66667, value: 0, easing: "steps(1, end)" },
        { offset: 0.68889, value: 1, easing: "steps(1, end)" },
        { offset: 0.71111, value: 0, easing: "steps(1, end)" },
        { offset: 0.73333, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techlineYellowR", property: "--mask-y", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.26667, value: 0, easing: "cubic-bezier(0.749, 0.02, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "techlines", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55556, value: 0, easing: "steps(1, end)" },
        { offset: 0.6, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.64444, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.68889, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick4", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick5", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tick6", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "topBtn1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.71111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75556, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.77778, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "topBtn3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.82222, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.84444, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88889, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "topBtn4", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.88889, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.97778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "triangles", property: "rotate", keyframes: [
        { offset: 0, value: "8deg", easing: "cubic-bezier(0.854, 0.05, 0.904, 0.758)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "triangles", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.37778, value: "0", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.73333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "wallet", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.77778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82222, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.86667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91111, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "watch", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px -100px", easing: "cubic-bezier(0.556, -0.002, 0, 1.009)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "wordmark", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.93333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.95556, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.97778, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "yellowLine", property: "rotate", keyframes: [
        { offset: 0, value: "60deg", easing: "cubic-bezier(0.392, 0.002, 0.725, 0.338)" },
        { offset: 0.48889, value: "53.84deg", easing: "cubic-bezier(0.94, 0.272, 0.861, 0.926)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "yellowLine", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.17778, value: "0", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.93333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "yellowRing", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.73333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
    ],
  },
  watchOut: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "activity", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "activity", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.20002, value: "-39.75px 0px", easing: "linear" },
        { offset: 1, value: "-39.75px 0px", easing: "linear" },
      ] },
      { key: "back", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "banner", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.90009, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine1", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "1 0", easing: "linear" },
      ] },
      { key: "blueLine2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.90009, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine2", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "1 0", easing: "linear" },
      ] },
      { key: "blueLine3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.20002, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.90009, value: 0.1961, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blueLine3", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "1 0", easing: "linear" },
      ] },
      { key: "blueRing", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "cubic-bezier(0.344, 0.004, 0.707, 0.214)" },
        { offset: 0.50005, value: "-5.959deg", easing: "cubic-bezier(0.428, 0.237, 0.841, 0.678)" },
        { offset: 0.70007, value: "-16.906deg", easing: "cubic-bezier(0.686, 0.957, 0.543, 0.974)" },
        { offset: 1, value: "-45deg", easing: "linear" },
      ] },
      { key: "blueRing", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.50005, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "charInfo", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "charInfo", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.20002, value: "-40.034px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "decoOut", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "decoOut", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.402, 0, 0, 1)" },
        { offset: 0.50005, value: "1.1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "dots", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "formation", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "formation", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "40.034px 0px", easing: "linear" },
      ] },
      { key: "gacha", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "gacha", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.20002, value: "-33.5px -1.5px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "group1", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group2", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group3", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group4", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.10001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group5", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group6", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group7", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group8", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "group9", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.10001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "home", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "hudBar", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "logo", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "logo", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px -271.95px", easing: "linear" },
      ] },
      { key: "mainRing", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "cubic-bezier(0.149, 0.176, 0.527, 0.858)" },
        { offset: 0.20002, value: "-4.592deg", easing: "cubic-bezier(0.458, -0.183, 0.847, 0.429)" },
        { offset: 0.40004, value: "-0.279deg", easing: "cubic-bezier(0.335, 0.095, 0.503, 0)" },
        { offset: 0.60006, value: "50.92deg", easing: "cubic-bezier(0.333, 0.254, 0.667, 0.806)" },
        { offset: 0.70007, value: "118.635deg", easing: "cubic-bezier(0.333, 0.882, 0.667, 0.774)" },
        { offset: 0.80008, value: "133.49deg", easing: "cubic-bezier(0.136, 0.427, 0.41, 0.959)" },
        { offset: 1, value: "140deg", easing: "linear" },
      ] },
      { key: "mainRing", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.402, 0, 0, 1)" },
        { offset: 0.50005, value: "1.1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "map", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.50005, value: 1, easing: "steps(1, end)" },
        { offset: 0.60006, value: 0, easing: "steps(1, end)" },
        { offset: 0.70007, value: 1, easing: "steps(1, end)" },
        { offset: 0.80008, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "mesh", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.50005, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "outRing", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.402, 0, 0, 1)" },
        { offset: 0.50005, value: "1.1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "purchase", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "purchase", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.30003, value: "-33.5px -1.5px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "quit", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techline1", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techline2", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techline3", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techline4", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techlineYellowL", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techlineYellowL", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "steps(1, end)" },
        { offset: 0.10001, value: 0, easing: "steps(1, end)" },
        { offset: 0.20002, value: 1, easing: "steps(1, end)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techlineYellowR", property: "--mask-y", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1.006)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "techlines", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.80008, value: 1, easing: "steps(1, end)" },
        { offset: 0.90009, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick1", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick2", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick3", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.50005, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.80008, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick4", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60006, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.70007, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick5", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tick6", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.10001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "topBtn1", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "topBtn3", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "topBtn4", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40004, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "triangles", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "cubic-bezier(0.965, -0.016, 0.681, 0.979)" },
        { offset: 1, value: "15deg", easing: "linear" },
      ] },
      { key: "triangles", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.50005, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "wallet", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "watch", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0px 0px -100px", easing: "linear" },
      ] },
      { key: "wordmark", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.10001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.20002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "yellowLine", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "cubic-bezier(0.344, 0.004, 0.707, 0.214)" },
        { offset: 0.50005, value: "5.959deg", easing: "cubic-bezier(0.428, 0.237, 0.841, 0.678)" },
        { offset: 0.70007, value: "16.906deg", easing: "cubic-bezier(0.686, 0.957, 0.543, 0.974)" },
        { offset: 1, value: "45deg", easing: "linear" },
      ] },
      { key: "yellowLine", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.50005, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
      { key: "yellowRing", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.50005, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0", easing: "linear" },
      ] },
    ],
  },
  watchLoop: {
    duration: 13683.3, loop: true,
    tracks: [
      { key: "blueRing", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "-15deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "decoOut", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "-15deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "logo", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.49939, value: "-90deg", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "mesh", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "25deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "outRing", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "-15deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "triangles", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "-15deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "yellowLine", property: "rotate", keyframes: [
        { offset: 0, value: "0deg", easing: "linear" },
        { offset: 0.49939, value: "-15deg", easing: "linear" },
        { offset: 0.99878, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
    ],
  },
  keyboardBtnHover: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "btn", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.252, 0.461, 0.307, 0.96)" },
        { offset: 0.59988, value: "0px 0px 2.5px", easing: "linear" },
        { offset: 1, value: "0px 0px 2.5px", easing: "linear" },
      ] },
      { key: "face", property: "opacity", keyframes: [
        { offset: 0, value: 0.8627, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39992, value: 0.8627, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59988, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "icon", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.476, 0.661, 0.208, 0.936)" },
        { offset: 0.9998, value: "0px 0px 5px", easing: "linear" },
        { offset: 1, value: "0px 0px 5px", easing: "linear" },
      ] },
      { key: "label", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.476, 0.661, 0.208, 0.936)" },
        { offset: 0.9998, value: "0px 0px 5px", easing: "linear" },
        { offset: 1, value: "0px 0px 5px", easing: "linear" },
      ] },
    ],
  },
  quickmenuIn: {
    duration: 1333.3, loop: false,
    tracks: [
      { key: "blurDeco", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.37501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.81252, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "center", property: "translate", keyframes: [
        { offset: 0, value: "0px 43px -36.5px", easing: "cubic-bezier(1, 0.039, 0.667, 1)" },
        { offset: 0.31251, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "content", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.1875, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.21251, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.23751, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26251, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "content", property: "rotate", keyframes: [
        { offset: 0, value: "40deg", easing: "linear" },
        { offset: 0.1875, value: "40deg", easing: "cubic-bezier(0.286, 0, 0, 1)" },
        { offset: 0.62502, value: "0deg", easing: "linear" },
        { offset: 1, value: "0deg", easing: "linear" },
      ] },
      { key: "content", property: "scale", keyframes: [
        { offset: 0, value: "0.9", easing: "linear" },
        { offset: 0.1875, value: "0.9", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "cycle1", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.15, value: "0", easing: "cubic-bezier(0.248, 0, 0, 1)" },
        { offset: 0.41251, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "cycle1", property: "translate", keyframes: [
        { offset: 0, value: "0px 45.5px", easing: "linear" },
        { offset: 0.15, value: "0px 45.5px", easing: "cubic-bezier(0.245, 0, 0.667, 0.938)" },
        { offset: 0.41251, value: "0px 2.758px", easing: "cubic-bezier(0.333, 0.59, 0, 1)" },
        { offset: 0.57501, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "cycle2", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "cubic-bezier(1, 0, 0.756, 1)" },
        { offset: 0.31251, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "cycle2", property: "translate", keyframes: [
        { offset: 0, value: "-32px 29.5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.67502, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "cycle3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.21251, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.41251, value: 0.098, easing: "linear" },
        { offset: 1, value: 0.098, easing: "linear" },
      ] },
      { key: "cycle3", property: "scale", keyframes: [
        { offset: 0, value: "0", easing: "linear" },
        { offset: 0.21251, value: "0", easing: "cubic-bezier(0.248, 0, 0, 1)" },
        { offset: 0.67502, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "cycle4", property: "--fill", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.25001, value: 0, easing: "cubic-bezier(0.426, 0, 0, 1)" },
        { offset: 0.75002, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "cycle4", property: "translate", keyframes: [
        { offset: 0, value: "0px -52px", easing: "linear" },
        { offset: 0.25001, value: "0px -52px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.81252, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "decoLine", property: "translate", keyframes: [
        { offset: 0, value: "0px 43px -36.5px", easing: "linear" },
        { offset: 0.0625, value: "0px 43px -36.5px", easing: "cubic-bezier(1, 0.036, 0.667, 1)" },
        { offset: 0.35001, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "infoDeco", property: "translate", keyframes: [
        { offset: 0, value: "-108px 0px", easing: "cubic-bezier(0.333, 0, 0, 0.992)" },
        { offset: 0.81252, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "left", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.125, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62502, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "left", property: "translate", keyframes: [
        { offset: 0, value: "-33px 0px", easing: "linear" },
        { offset: 0.125, value: "-33px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62502, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "line1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.1375, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.1625, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.1875, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.21251, value: 1, easing: "linear" },
        { offset: 0.42501, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47501, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50001, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "line2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.21251, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.23751, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26251, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.28751, value: 1, easing: "linear" },
        { offset: 0.50001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.52501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.57501, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "line3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.28751, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.31251, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.33751, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.36251, value: 1, easing: "linear" },
        { offset: 0.50001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.52501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.57501, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "line4", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.37501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.42501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45001, value: 1, easing: "linear" },
        { offset: 0.52501, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55001, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.57501, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.60002, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "mainCycle", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.37501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.40001, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.42501, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45001, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "right", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.125, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62502, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "right", property: "translate", keyframes: [
        { offset: 0, value: "55.25px 0px", easing: "linear" },
        { offset: 0.125, value: "55.25px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62502, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "roundBg", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.0875, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.37501, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "roundLogo", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.31251, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.32501, value: 0.098, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.33751, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.35001, value: 0.098, easing: "linear" },
        { offset: 1, value: 0.098, easing: "linear" },
      ] },
      { key: "scrim", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.0625, value: 0.3137, easing: "linear" },
        { offset: 1, value: 0.3137, easing: "linear" },
      ] },
    ],
  },
  missionIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "bgDeco", property: "translate", keyframes: [
        { offset: 0, value: "0px -40px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "bgMask", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 0.2, easing: "linear" },
        { offset: 1, value: 0.2, easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "100px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "detailLine", property: "scale", keyframes: [
        { offset: 0, value: "0 1", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "listBody", property: "translate", keyframes: [
        { offset: 0, value: "-31px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "listDeco", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.59995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.67994, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83993, value: 0.298, easing: "linear" },
        { offset: 1, value: 0.298, easing: "linear" },
      ] },
      { key: "listTitle", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "listTitleLine", property: "scale", keyframes: [
        { offset: 0, value: "0 1", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "listTitleText", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.63995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.71994, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.87993, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px -40px", easing: "cubic-bezier(0.164, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "topDeco1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.39997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47996, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63995, value: 0.298, easing: "linear" },
        { offset: 1, value: 0.298, easing: "linear" },
      ] },
      { key: "topDeco2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.75994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83993, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.91993, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 0.298, easing: "linear" },
        { offset: 1, value: 0.298, easing: "linear" },
      ] },
      { key: "topLine", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.59995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.67994, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83993, value: 0.298, easing: "linear" },
        { offset: 1, value: 0.298, easing: "linear" },
      ] },
      { key: "topLogo", property: "translate", keyframes: [
        { offset: 0, value: "0px 7px", easing: "cubic-bezier(0.111, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  missionOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "100px 0px", easing: "linear" },
        { offset: 1, value: "100px 0px", easing: "linear" },
      ] },
      { key: "detailLine", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0 1", easing: "linear" },
        { offset: 1, value: "0 1", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "listBody", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-31px 0px", easing: "linear" },
        { offset: 1, value: "-31px 0px", easing: "linear" },
      ] },
      { key: "listDeco", property: "opacity", keyframes: [
        { offset: 0, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39992, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59988, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "listTitle", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "listTitleLine", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0 1", easing: "linear" },
        { offset: 1, value: "0 1", easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -40px", easing: "linear" },
        { offset: 1, value: "0px -40px", easing: "linear" },
      ] },
      { key: "topLogo", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px 7px", easing: "linear" },
        { offset: 1, value: "0px 7px", easing: "linear" },
      ] },
    ],
  },
  missionCellIn: {
    duration: 200, loop: false,
    tracks: [
      { key: "cell", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  missionTrackLoop: {
    duration: 1000, loop: true,
    tracks: [
      { key: "ring", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 0.5, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ring", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 0.5, value: "1.333", easing: "linear" },
        { offset: 1, value: "1.333", easing: "linear" },
      ] },
      { key: "ring1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.5, value: 0, easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "ring1", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "linear" },
        { offset: 0.5, value: "1", easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 1, value: "1.5", easing: "linear" },
      ] },
      { key: "ring2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 0.5, value: 1, easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ring2", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 1, value: "2", easing: "linear" },
      ] },
      { key: "ringOuter", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 0.5, value: "1.1", easing: "cubic-bezier(0.333, 0.333, 0.667, 0.667)" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
    ],
  },
  missionInfoIn: {
    duration: 516.7, loop: false,
    tracks: [
      { key: "actions", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.35482, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "actions", property: "translate", keyframes: [
        { offset: 0, value: "32px 0px", easing: "linear" },
        { offset: 0.35482, value: "32px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99994, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "body", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.19354, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "body", property: "translate", keyframes: [
        { offset: 0, value: "31.5px 0px", easing: "linear" },
        { offset: 0.19354, value: "31.5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99994, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "rewards", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.2903, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "rewards", property: "translate", keyframes: [
        { offset: 0, value: "32px 0px", easing: "linear" },
        { offset: 0.2903, value: "32px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99994, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.09677, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "32px 0px", easing: "linear" },
        { offset: 0.09677, value: "32px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99994, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  snsBasicIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "sideTabs", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "sideTabs", property: "translate", keyframes: [
        { offset: 0, value: "-80px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "tabs", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tabs", property: "translate", keyframes: [
        { offset: 0, value: "0px -30px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "0px -32.5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  snsFriendIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "dialog", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "dialog", property: "translate", keyframes: [
        { offset: 0, value: "50px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "list", property: "translate", keyframes: [
        { offset: 0, value: "-50px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  snsFriendOut: {
    duration: 133.3, loop: false,
    tracks: [
      { key: "dialog", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "dialog", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "50px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "list", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "-50px 0px", easing: "linear" },
      ] },
    ],
  },
  snsCellIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "cell", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "cellBadge", property: "translate", keyframes: [
        { offset: 0, value: "-11px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "cellBody", property: "translate", keyframes: [
        { offset: 0, value: "-11px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "cellSel", property: "translate", keyframes: [
        { offset: 0, value: "-11px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  snsCellSelectIn: {
    duration: 266.7, loop: false,
    tracks: [
      { key: "sel", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62492, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "selFrame", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.62492, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.74991, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.87489, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99988, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "selLine", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.62492, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.74991, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.87489, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99988, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  snsDialogChange: {
    duration: 250, loop: false,
    tracks: [
      { key: "composer", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "head", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "messages", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  snsEmptyIn: {
    duration: 500, loop: false,
    tracks: [
      { key: "bg", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0.298, easing: "linear" },
      ] },
      { key: "deco", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "decoLine", property: "scale", keyframes: [
        { offset: 0, value: "1 0", easing: "linear" },
        { offset: 0.23333, value: "1 0", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.63333, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "line", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "line2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26667, value: 0.09, easing: "linear" },
        { offset: 1, value: 0.09, easing: "linear" },
      ] },
      { key: "mask", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.26667, value: 0.698, easing: "linear" },
        { offset: 1, value: 0.698, easing: "linear" },
      ] },
      { key: "tips", property: "scale", keyframes: [
        { offset: 0, value: "0 1", easing: "linear" },
        { offset: 0.16667, value: "0 1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.5, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "tipsBg", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.5, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76667, value: 0.2, easing: "linear" },
        { offset: 1, value: 0.2, easing: "linear" },
      ] },
      { key: "tipsLineL", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.43333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.7, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tipsLineL", property: "translate", keyframes: [
        { offset: 0, value: "-14.653px 0px", easing: "linear" },
        { offset: 0.16667, value: "-14.653px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "tipsLineR", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.43333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.7, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tipsLineR", property: "translate", keyframes: [
        { offset: 0, value: "14.652px 0px", easing: "linear" },
        { offset: 0.16667, value: "14.652px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "tipsText", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.43333, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.5, value: 0.8, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.56667, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63333, value: 0.8, easing: "linear" },
        { offset: 1, value: 0.8, easing: "linear" },
      ] },
    ],
  },
  prtsOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "bigCard", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "bigCard", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-50px 0px", easing: "linear" },
        { offset: 1, value: "-50px 0px", easing: "linear" },
      ] },
      { key: "bigCardArt", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-15px 0px", easing: "linear" },
        { offset: 1, value: "-15px 0px", easing: "linear" },
      ] },
      { key: "card1", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "card1", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "50px 0px", easing: "linear" },
        { offset: 1, value: "50px 0px", easing: "linear" },
      ] },
      { key: "card2", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "card2", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "50px 0px", easing: "linear" },
        { offset: 1, value: "50px 0px", easing: "linear" },
      ] },
      { key: "card3", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "card3", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "50px 0px", easing: "linear" },
        { offset: 1, value: "50px 0px", easing: "linear" },
      ] },
      { key: "ruleBottom", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleBottom", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px 23.75px", easing: "linear" },
        { offset: 1, value: "0px 23.75px", easing: "linear" },
      ] },
      { key: "ruleBottomShadow", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleBottomShadow", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px 45.25px", easing: "linear" },
        { offset: 1, value: "0px 45.25px", easing: "linear" },
      ] },
      { key: "ruleTop", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleTop", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -24.25px", easing: "linear" },
        { offset: 1, value: "0px -24.25px", easing: "linear" },
      ] },
      { key: "ruleTopDeco", property: "opacity", keyframes: [
        { offset: 0, value: 0.298, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleTopShadow", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleTopShadow", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -41.5px", easing: "linear" },
        { offset: 1, value: "0px -41.5px", easing: "linear" },
      ] },
      { key: "slot", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -40px", easing: "linear" },
        { offset: 1, value: "0px -40px", easing: "linear" },
      ] },
      { key: "topDeco", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
    ],
  },
  prtsCardHover: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "art", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.331, 0.011, 0.01, 1.002)" },
        { offset: 0.99992, value: "1.05", easing: "linear" },
        { offset: 1, value: "1.05", easing: "linear" },
      ] },
      { key: "frame", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 0.6, easing: "linear" },
        { offset: 1, value: 0.6, easing: "linear" },
      ] },
      { key: "icon", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(0.331, 0.011, 0.01, 1.002)" },
        { offset: 0.99992, value: "1.05", easing: "linear" },
        { offset: 1, value: "1.05", easing: "linear" },
      ] },
      { key: "light", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 0.149, easing: "linear" },
        { offset: 1, value: 0.149, easing: "linear" },
      ] },
    ],
  },
  wikiGroupIn: {
    duration: 666.7, loop: false,
    tracks: [
      { key: "bgDeco1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.17499, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 0.3, easing: "linear" },
        { offset: 1, value: 0.3, easing: "linear" },
      ] },
      { key: "bgDeco1", property: "translate", keyframes: [
        { offset: 0, value: "0px 10px", easing: "linear" },
        { offset: 0.17499, value: "0px 10px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62497, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "bgDeco2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.27499, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 0.3, easing: "linear" },
        { offset: 1, value: 0.3, easing: "linear" },
      ] },
      { key: "bgDeco3", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.17499, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 0.2, easing: "linear" },
        { offset: 1, value: 0.2, easing: "linear" },
      ] },
      { key: "grid", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "grid", property: "translate", keyframes: [
        { offset: 0, value: "50px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62497, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "groups", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "groups", property: "translate", keyframes: [
        { offset: 0, value: "-100px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62497, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "groupsLine", property: "scale", keyframes: [
        { offset: 0, value: "1 0", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99995, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
    ],
  },
  wikiCellIn: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "cell", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "cell", property: "translate", keyframes: [
        { offset: 0, value: "-10px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "cellTick", property: "opacity", keyframes: [
        { offset: 0, value: 0.4, easing: "linear" },
        { offset: 0.50005, value: 0.4, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0.2, easing: "linear" },
      ] },
    ],
  },
  wikiItemIn: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "item", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "itemBody", property: "translate", keyframes: [
        { offset: 0, value: "-10px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  settingIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "content", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "content", property: "translate", keyframes: [
        { offset: 0, value: "0px 26px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "tabs", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tabs", property: "translate", keyframes: [
        { offset: 0, value: "0px -40px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px -40px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  settingOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "content", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.4999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "content", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px 26px", easing: "linear" },
        { offset: 1, value: "0px 26px", easing: "linear" },
      ] },
      { key: "tabs", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.4999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "tabs", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -40px", easing: "linear" },
        { offset: 1, value: "0px -40px", easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.4999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -40px", easing: "linear" },
        { offset: 1, value: "0px -40px", easing: "linear" },
      ] },
    ],
  },
  settingChange: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.50005, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  toggleToLeft: {
    duration: 200, loop: false,
    tracks: [
      { key: "knob", property: "--anchor-max-x", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "knob", property: "--anchor-min-x", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "knob", property: "translate", keyframes: [
        { offset: 0, value: "4px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "leftText", property: "opacity", keyframes: [
        { offset: 0, value: 0.698, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.41667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "rightText", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.41667, value: 0.698, easing: "linear" },
        { offset: 1, value: 0.698, easing: "linear" },
      ] },
    ],
  },
  toggleToRight: {
    duration: 200, loop: false,
    tracks: [
      { key: "knob", property: "--anchor-max-x", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "knob", property: "--anchor-min-x", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "knob", property: "translate", keyframes: [
        { offset: 0, value: "-4px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "leftText", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.41667, value: 0.698, easing: "linear" },
        { offset: 1, value: 0.698, easing: "linear" },
      ] },
      { key: "rightText", property: "opacity", keyframes: [
        { offset: 0, value: 0.698, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.41667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  charInfoIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "bottomMask", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 0.7059, easing: "linear" },
        { offset: 1, value: 0.7059, easing: "linear" },
      ] },
      { key: "bottomMenu", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "bottomMenu", property: "translate", keyframes: [
        { offset: 0, value: "-100px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "81.5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "left", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "left", property: "translate", keyframes: [
        { offset: 0, value: "-106px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "list", property: "translate", keyframes: [
        { offset: 0, value: "0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "listSide", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "menu", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "menu", property: "translate", keyframes: [
        { offset: 0, value: "107.05px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  charInfoOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "bottomMask", property: "opacity", keyframes: [
        { offset: 0, value: 0.7059, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "bottomMenu", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "bottomMenu", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-25px 0px", easing: "linear" },
        { offset: 1, value: "-25px 0px", easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "81.5px 0px", easing: "linear" },
        { offset: 1, value: "81.5px 0px", easing: "linear" },
      ] },
      { key: "left", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "left", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-100px 0px", easing: "linear" },
        { offset: 1, value: "-100px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "list", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -25px", easing: "linear" },
        { offset: 1, value: "0px -25px", easing: "linear" },
      ] },
      { key: "listSide", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "menu", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "menu", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: "107.05px 0px", easing: "linear" },
        { offset: 1, value: "107.05px 0px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -25px", easing: "linear" },
        { offset: 1, value: "0px -25px", easing: "linear" },
      ] },
      { key: "top", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "top", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -25px", easing: "linear" },
        { offset: 1, value: "0px -25px", easing: "linear" },
      ] },
    ],
  },
  charBasicIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "attrs", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.71994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.75994, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83993, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "info", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "info", property: "translate", keyframes: [
        { offset: 0, value: "25px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "level", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59995, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.67994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "nameplate", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.31997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.55995, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "skills", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.75994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83993, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.87993, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "tags", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.59995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63995, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.67994, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.71994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  charBasicSwitch: {
    duration: 500, loop: false,
    tracks: [
      { key: "root", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.5, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  charListIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "root", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59995, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "root", property: "translate", keyframes: [
        { offset: 0, value: "-40px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  charMenuSelectIn: {
    duration: 500, loop: false,
    tracks: [
      { key: "deco", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.5, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 0.2, easing: "linear" },
        { offset: 1, value: 0.2, easing: "linear" },
      ] },
      { key: "icon", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.5, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.73333, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "plate", property: "--size-x", keyframes: [
        { offset: 0, value: -55, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "plate", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.16667, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  charMenuSelectOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "deco", property: "opacity", keyframes: [
        { offset: 0, value: 0.2, easing: "linear" },
        { offset: 0.29994, value: 0.2, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79984, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "icon", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.29994, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79984, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "plate", property: "--size-x", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: -55, easing: "linear" },
        { offset: 1, value: -55, easing: "linear" },
      ] },
      { key: "plate", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.4999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
    ],
  },
  charRightIn: {
    duration: 666.7, loop: false,
    tracks: [
      { key: "panel", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99995, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "panel", property: "translate", keyframes: [
        { offset: 0, value: "100px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99995, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  charRightOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "panel", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "panel", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "50px 0px", easing: "linear" },
        { offset: 1, value: "50px 0px", easing: "linear" },
      ] },
    ],
  },
  charGyroOut: {
    duration: 100, loop: false,
    tracks: [
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: "85.5px 0px", easing: "linear" },
      ] },
      { key: "left", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "left", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "-106px 0px", easing: "linear" },
      ] },
    ],
  },
  charListNewIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "band", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "band", property: "translate", keyframes: [
        { offset: 0, value: "-100px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  charListNewOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "band", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "band", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "-100px 0px", easing: "linear" },
        { offset: 1, value: "-100px 0px", easing: "linear" },
      ] },
    ],
  },
  charRowIn: {
    duration: 1183.3, loop: false,
    tracks: [
      { key: "row", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.15493, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.42255, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "row", property: "translate", keyframes: [
        { offset: 0, value: "-10px 0px", easing: "linear" },
        { offset: 0.15493, value: "-10px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.71833, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  guideMediaIn: {
    duration: 916.7, loop: false,
    tracks: [
      { key: "arrows", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.36362, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.43635, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45453, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.49089, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.52725, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "blur", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30908, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "close", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "frame", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45453, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "frame", property: "scale", keyframes: [
        { offset: 0, value: "0.9", easing: "linear" },
        { offset: 0.30908, value: "0.9", easing: "cubic-bezier(0.164, 0, 0, 1)" },
        { offset: 0.69088, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "hint", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "index", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.36362, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.43635, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45453, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.49089, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.52725, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "media", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.69088, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "media", property: "scale", keyframes: [
        { offset: 0, value: "0.9", easing: "linear" },
        { offset: 0.30908, value: "0.9", easing: "cubic-bezier(0.164, 0, 0, 1)" },
        { offset: 0.69088, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "ramp", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30908, value: 0.5, easing: "linear" },
        { offset: 1, value: 0.5, easing: "linear" },
      ] },
      { key: "rule", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "ruleLine", property: "scale", keyframes: [
        { offset: 0, value: "0 1", easing: "linear" },
        { offset: 0.09091, value: "0 1", easing: "cubic-bezier(0.198, 0, 0, 1)" },
        { offset: 0.69088, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
      { key: "ruleLine2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.69088, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "sideL", property: "--size-y", keyframes: [
        { offset: 0, value: 41, easing: "linear" },
        { offset: 0.30908, value: 41, easing: "cubic-bezier(0.167, 0, 0, 1)" },
        { offset: 0.76361, value: 270, easing: "linear" },
        { offset: 1, value: 270, easing: "linear" },
      ] },
      { key: "sideL", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45453, value: 0.1, easing: "linear" },
        { offset: 1, value: 0.1, easing: "linear" },
      ] },
      { key: "sideL", property: "translate", keyframes: [
        { offset: 0, value: "15px 0px", easing: "linear" },
        { offset: 0.30908, value: "15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.76361, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "sideLTick", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.65452, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.69088, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.72725, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "sideR", property: "--size-y", keyframes: [
        { offset: 0, value: 41, easing: "linear" },
        { offset: 0.30908, value: 41, easing: "cubic-bezier(0.163, 0, 0, 1)" },
        { offset: 0.76361, value: 270, easing: "linear" },
        { offset: 1, value: 270, easing: "linear" },
      ] },
      { key: "sideR", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.45453, value: 0.1, easing: "linear" },
        { offset: 1, value: 0.1, easing: "linear" },
      ] },
      { key: "sideR", property: "translate", keyframes: [
        { offset: 0, value: "-15px 0px", easing: "linear" },
        { offset: 0.30908, value: "-15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.76361, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "sideRTick", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.65452, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.69088, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.72725, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "text", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.76361, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "ticks", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.52725, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.56362, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59998, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63634, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.65452, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.69088, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.72725, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.74543, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.78179, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.81815, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.83633, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.8727, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.90906, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.92724, value: 0.2745, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9636, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99996, value: 0.2745, easing: "linear" },
        { offset: 1, value: 0.2745, easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.30908, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63634, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  guideMediaOut: {
    duration: 200, loop: false,
    tracks: [
      { key: "arrows", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "blur", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "linear" },
        { offset: 0.16667, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "close", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "frame", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "frame", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0.899", easing: "linear" },
      ] },
      { key: "hint", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "index", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "media", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "media", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0.899", easing: "linear" },
      ] },
      { key: "ramp", property: "opacity", keyframes: [
        { offset: 0, value: 0.5, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "rule", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ruleLine", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 1, value: "0 1", easing: "linear" },
      ] },
      { key: "ruleLine2", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "sideL", property: "opacity", keyframes: [
        { offset: 0, value: 0.102, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "sideLTick", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "sideR", property: "opacity", keyframes: [
        { offset: 0, value: 0.102, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "sideRTick", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "text", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "ticks", property: "opacity", keyframes: [
        { offset: 0, value: 0.27, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
    ],
  },
  popupIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "band", property: "--size-x", keyframes: [
        { offset: 0, value: -960, easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.47996, value: 214, easing: "linear" },
        { offset: 0.99992, value: 214, easing: "linear" },
        { offset: 1, value: 214, easing: "linear" },
      ] },
      { key: "band", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47996, value: 1, easing: "linear" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "blur", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 1, easing: "linear" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "body", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.79994, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "btnPlate1", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.31997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47996, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "btnPlate2", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.31997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.47996, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "btnPlates", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.47996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "btnPlates", property: "translate", keyframes: [
        { offset: 0, value: "5px 0px", easing: "linear" },
        { offset: 0.47996, value: "5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "btns", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.47996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "btns", property: "translate", keyframes: [
        { offset: 0, value: "5px 0px", easing: "linear" },
        { offset: 0.47996, value: "5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "decoL", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.47996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "decoL", property: "translate", keyframes: [
        { offset: 0, value: "5px 0px", easing: "linear" },
        { offset: 0.47996, value: "5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "decoR", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.47996, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "decoR", property: "translate", keyframes: [
        { offset: 0, value: "5px 0px", easing: "linear" },
        { offset: 0.47996, value: "5px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "scrim", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 0.5, easing: "linear" },
        { offset: 0.99992, value: 0.5, easing: "linear" },
        { offset: 1, value: 0.5, easing: "linear" },
      ] },
      { key: "shadow", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.39997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59995, value: 1, easing: "linear" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "warning", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.55995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.59995, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.63995, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.67994, value: 1, easing: "linear" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
    ],
  },
  popupOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "btnPlates", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "btns", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "popup", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
    ],
  },
  toastIn: {
    duration: 283.3, loop: false,
    tracks: [
      { key: "label", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.7648, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.82363, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88246, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.94129, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "text", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.64713, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.7648, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.88246, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "toast", property: "scale", keyframes: [
        { offset: 0, value: "0 1", easing: "cubic-bezier(0.531, 0, 0, 1)" },
        { offset: 0.88246, value: "1", easing: "linear" },
        { offset: 1, value: "1", easing: "linear" },
      ] },
    ],
  },
  toastOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "label", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.09998, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.29994, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "toast", property: "scale", keyframes: [
        { offset: 0, value: "1", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0 1", easing: "linear" },
        { offset: 1, value: "0 1", easing: "linear" },
      ] },
    ],
  },
  tabSelectIn: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "slc", property: "--size-y", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.29, 0, 0, 1)" },
        { offset: 0.30003, value: 56, easing: "linear" },
        { offset: 0.50005, value: 56, easing: "linear" },
        { offset: 1, value: 56, easing: "linear" },
      ] },
      { key: "slcFlash", property: "--size-y", keyframes: [
        { offset: 0, value: -18.5371, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.50005, value: 20.15, easing: "linear" },
        { offset: 1, value: 20.15, easing: "linear" },
      ] },
      { key: "slcFlash", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.25002, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "slcFlash", property: "translate", keyframes: [
        { offset: 0, value: "0px -19.344px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.50005, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "slcIcon", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "slcIcon", property: "translate", keyframes: [
        { offset: 0, value: "0px -5px", easing: "cubic-bezier(0.25, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "slcName", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "slcName", property: "translate", keyframes: [
        { offset: 0, value: "0px -5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  tabSelectOut: {
    duration: 333.3, loop: false,
    tracks: [
      { key: "flash", property: "--size-y", keyframes: [
        { offset: 0, value: 56, easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.30003, value: -18.5371, easing: "linear" },
        { offset: 1, value: -18.5371, easing: "linear" },
      ] },
      { key: "flash", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.05001, value: 1, easing: "linear" },
        { offset: 0.15002, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.30003, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "flash", property: "translate", keyframes: [
        { offset: 0, value: "0px 19.419px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.30003, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "icon", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "icon", property: "translate", keyframes: [
        { offset: 0, value: "0px 5px", easing: "cubic-bezier(0.249, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "name", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.50005, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "name", property: "translate", keyframes: [
        { offset: 0, value: "0px 5px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  mailIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "action", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "action", property: "translate", keyframes: [
        { offset: 0, value: "40px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "attach", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "attach", property: "translate", keyframes: [
        { offset: 0, value: "40px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "deco", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.07999, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.15999, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.23998, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "40px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "head", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "head", property: "translate", keyframes: [
        { offset: 0, value: "40px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.39997, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "listBtns", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.39997, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "listBtns", property: "translate", keyframes: [
        { offset: 0, value: "0px 10px", easing: "linear" },
        { offset: 0.39997, value: "0px 10px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "0px -25px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  mailOut: {
    duration: 166.7, loop: false,
    tracks: [
      { key: "action", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "action", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "40px 0px", easing: "linear" },
        { offset: 1, value: "40px 0px", easing: "linear" },
      ] },
      { key: "attach", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "attach", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "40px 0px", easing: "linear" },
        { offset: 1, value: "40px 0px", easing: "linear" },
      ] },
      { key: "deco", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.19996, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "40px 0px", easing: "linear" },
        { offset: 1, value: "40px 0px", easing: "linear" },
      ] },
      { key: "head", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "head", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "40px 0px", easing: "linear" },
        { offset: 1, value: "40px 0px", easing: "linear" },
      ] },
      { key: "list", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "listBtns", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "listBtns", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px 10px", easing: "linear" },
        { offset: 1, value: "0px 10px", easing: "linear" },
      ] },
      { key: "title", property: "opacity", keyframes: [
        { offset: 0, value: 1, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.9998, value: 0, easing: "linear" },
        { offset: 1, value: 0, easing: "linear" },
      ] },
      { key: "title", property: "translate", keyframes: [
        { offset: 0, value: "0px 0px", easing: "cubic-bezier(1, 0, 0.667, 1)" },
        { offset: 0.9998, value: "0px -25px", easing: "linear" },
        { offset: 1, value: "0px -25px", easing: "linear" },
      ] },
    ],
  },
  mailContentIn: {
    duration: 666.7, loop: false,
    tracks: [
      { key: "action", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.37498, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99995, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "action", property: "translate", keyframes: [
        { offset: 0, value: "15px 0px", easing: "linear" },
        { offset: 0.37498, value: "15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99995, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "attach", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.24999, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.87496, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "attach", property: "translate", keyframes: [
        { offset: 0, value: "15px 0px", easing: "linear" },
        { offset: 0.24999, value: "15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.87496, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "detail", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "linear" },
        { offset: 0.12499, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.74996, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "detail", property: "translate", keyframes: [
        { offset: 0, value: "15px 0px", easing: "linear" },
        { offset: 0.12499, value: "15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.74996, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
      { key: "head", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.62497, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "head", property: "translate", keyframes: [
        { offset: 0, value: "15px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.62497, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
  mailCellIn: {
    duration: 416.7, loop: false,
    tracks: [
      { key: "cell", property: "opacity", keyframes: [
        { offset: 0, value: 0, easing: "cubic-bezier(0.333, 0, 0.667, 1)" },
        { offset: 0.99992, value: 1, easing: "linear" },
        { offset: 1, value: 1, easing: "linear" },
      ] },
      { key: "cell", property: "translate", keyframes: [
        { offset: 0, value: "-10px 0px", easing: "cubic-bezier(0.333, 0, 0, 1)" },
        { offset: 0.99992, value: "0px 0px", easing: "linear" },
        { offset: 1, value: "0px 0px", easing: "linear" },
      ] },
    ],
  },
};
