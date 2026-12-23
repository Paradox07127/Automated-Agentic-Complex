---
id: breeze-voice
group: talk
title: Breeze Voice: Models, Voice Styles and Emotion
order: 3
plugin: voice
target: {"page":"features","item":"voiceProvider"}
related: voice, no-voice, reply-language
---

Breeze is the default voice. It listens to a short reference audio, learns the Operator’s voice, and speaks with it on your computer. If you have not got her talking yet, see [Voice](voice.md) first.

## Choose a model

Download and switch models in [Features › Voice › Voice model](app:features/voiceModelSource).

| Model | Download | Mac memory | Windows graphics memory | Good for |
| --- | --- | --- | --- | --- |
| Standard (default) | 3.6 GB | About 3.8 GB | About 4.7 GB | Most computers |
| Compact | 2.5 GB | About 2.9 GB | About 3.5 GB | Tight memory or graphics memory |
| Full | 6.3 GB | About 6.6 GB | About 7.2 GB | Plenty of graphics memory |

- If a download stops, click again and it carries on. A damaged file is deleted by itself and must be downloaded again.
- If the download is slow or cannot connect, switch “Model Download Source” to the mirror. With “Automatic”, the mirror is used when Hugging Face does not answer.
- If you already have a `.gguf` file, use “Import a local model”. The app makes a copy and leaves the original file as it is.
- The model is for non-commercial use only.

## Change her voice

When the Operator pack comes with reference audio, it works right away. To use a different one:

1. Open [Operator › Voice](app:character/voice) and go to “Voice Style”.
2. Click “Choose File” and pick an audio file (WAV, MP3, M4A, OGG or FLAC).
3. In “Reference Transcript”, enter exactly what it says, word for word, and click “Add”.
4. Click “Use” for it in the list, then go to the “Audio Log” and click “Preview”.

Good reference audio:

- 3 to 15 seconds long; at least 2 seconds, at most 30.
- Only one person speaking, with no background music or noise.
- A calm tone. She will usually sound like this clip.

With built-in Breeze, uploaded audio stays only on your computer, and it stays when the Operator pack is updated. With a Breeze service, the clip and its transcript are also sent to the computer that runs the service. Use only voices you have the right to use.

## Tune emotion

Everything is in “Voice Style”, saved separately for each Operator. Emotion Strength and Advanced Parameters are saved as soon as you change them and take effect from the next line; “Undo” cannot take them back. To go back, set them to their old values, or click “Reset to Default” for Advanced Parameters. Loudness Adjustment needs “Apply” in the bottom bar; before you click “Apply”, click “Undo” to drop it.

| Setting | What it does | Range |
| --- | --- | --- |
| Emotion Strength | How clearly emotion shows in emotional lines. Calm lines are not affected | 1 to 3, default 1.5 |
| Loudness Adjustment | Brings this Operator to the same volume when she is quieter or louder than others | -12 to +12 dB, default 0 |
| Advanced Parameters | Randomness, candidate count, random seed and emotion instructions. With a fixed number as the random seed, the same line is read the same way every time; by default each line is random. If you are not sure, leave them alone | |

If you mess things up: for Advanced Parameters, click “Reset to Default”; this takes effect at once. Set Emotion Strength back to 1.5. Set Loudness Adjustment back to 0, then click “Apply”.

## Laughs and sighs

Now and then she adds a laugh, a sigh, a cough or a throat-clear to what she says. You do not see these in the text. If you do not want to hear them, turn off [Sounds in Speech](app:features/voiceInlineSounds).

## Common questions

**The voice does not sound like her**: use a cleaner reference audio, and check that the transcript matches word for word.

**The emotion is too strong**: turn Emotion Strength down toward 1.

**Only text is shown**: when the voice style is Japanese, Breeze cannot speak it. Switch [Voice interface](app:features/voiceProvider) to GPT-SoVITS. For other causes, see [She Doesn’t Talk or Has No Sound](../trouble/no-voice.md).
