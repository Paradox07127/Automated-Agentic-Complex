---
id: no-voice
group: trouble
title: She Doesn’t Talk or Has No Sound
order: 2
target: {"page":"features","item":"tts"}
related: voice, breeze-voice, model-offline, copy-diagnostics
---

First tell which case it is, then read on:

- **There is not even text**: the model is the problem. See [The Model Won’t Connect](model-offline.md).
- **There is text, but no sound**: see the next section.
- **She cannot hear you**: see the last section.

## Text, but no sound

When she can’t say a line aloud, a red card beside her gives the reason. It stays until you close it or her voice works again, and for at least half a minute so you can read it. Once closed, it comes back only for a new failure after the voice has worked or you have chosen another voice engine.

1. Open [Features › Voice](app:features/plugins.voice). Check that “Voice” and [Operator Voice Output](app:features/mute) are both on, and that [Voice Volume](app:features/voice_volume) is not 0. On a slower computer, the app turns Operator Voice Output off by itself the first time it starts.
2. See what [Voice status](app:features/tts) says, and follow the table below.
3. Go to [Operator › Voice](app:character/voice) and click “Preview” in the “Audio Log”. If you hear it, voice works.
4. If you hear the preview but not her on the desktop, check that [Sound Output](app:features/soundOutput) is the right device.

| Voice status says | What to do |
| --- | --- |
| Breeze voice model not installed yet | Click “Download”, about 3.6 GB |
| This Operator has no reference audio yet | With Breeze, upload one under “Voice Style” on [Operator › Voice](app:character/voice). GPT-SoVITS uses only the Operator pack’s own; if it has none, switch back to Breeze |
| Breeze doesn’t support this language yet | The voice style is Japanese. Switch [Voice interface](app:features/voiceProvider) to GPT-SoVITS |
| Service unavailable, Connection lost, or Response timed out | The service you host yourself is not running. Check it, then click “Reconnect” |

**It says it is fine, then fails a while later**: most likely there is not enough memory or graphics memory. The app has no message for this. Open [Voice model](app:features/voiceModelSource), find the “Compact” row above the list, click “Download”, and click “Use this” when it is done. Or close programs that use graphics memory.

## Sometimes there is sound, sometimes not

In these cases there is only text, and that is normal:

- When she is hidden, what she says on her own, and reminders, make no sound. When you ask her something, she still speaks.
- When DND is on, or you are in a meeting or sharing the screen, she does not say greetings, her reactions when you click her, reminders or task results.
- While you watch a video or play a game in full screen, she does not say reminders or task results.
- While you type, what she wants to say herself shows as text only.
- The first line after a long silence must load the model first, so it is a little slower.

When only one Operator is too quiet, adjust “Loudness Adjustment” under “Voice Style” on [Operator › Voice](app:character/voice).

## She cannot hear you

1. A Mac needs macOS 26 or later.
2. In [System Permissions](app:settings/privacy/perms), check that the microphone is allowed. On a Mac, talking with the right Option key also needs “Input Monitoring”.
3. In [Microphone](app:features/micDevice), check that the right device is chosen.
4. Hold {key:hk_ptt} for more than half a second, and start talking once you see “Recording”.

When it says “No speech recognized”, it recorded something but could not make it out. Move closer to the microphone and try again.

If it still does not work, [copy diagnostic info](copy-diagnostics.md). For more, see [Troubleshooting › Sound](../../troubleshooting.md#声音).
