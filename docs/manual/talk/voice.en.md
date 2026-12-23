---
id: voice
group: talk
title: Voice: Hear Her, Talk to Her
order: 2
plugin: voice
target: {"page":"features","item":"plugins.voice"}
tour: teach-voice
related: breeze-voice, ai-chat, reply-language, no-voice
---

Let the Operator speak her replies out loud, and talk to her directly.

- **Hear her**: by default this uses the built-in Breeze voice. It is made on your computer, with no internet and no cost. The first time, you download a voice model of about 3.6 GB.
- **Talk to her**: hold {key:hk_ptt}, speak, and let go to send. Your recording is turned into text on this computer only. It is not uploaded.

The two do not depend on each other. You can use just one.

## Before you start

| What you need | macOS | Windows |
| --- | --- | --- |
| Hear her | Apple silicon, about 3.8 GB of free memory | A separate NVIDIA graphics card is recommended, about 4.7 GB of free graphics memory |
| Talk to her | **macOS 26 or later** | A working microphone |
| Permissions | Microphone; with the default talk key, also “Input Monitoring” | Allow desktop apps to use the microphone in the system settings |

- The “Voice” switch is in [Features › Voice](app:features/plugins.voice). It is on by default. On a computer with neither Apple silicon nor a separate NVIDIA graphics card, her speech is very slow: the first time it starts, the app turns [Operator Voice Output](app:features/mute) off, so she only shows text, and you can still hold to talk. To hear her, turn it on; the app first tells you that this computer will be slow.
- She must be able to reply to you before she has anything to say. If you have not connected a model yet, see [AI Chat](ai-chat.md) first.

## Hear her talk

1. Open [Features › Voice](app:features/tts) and click “Download (3.6 GB)” next to “Voice status”.
2. Wait for it to finish. If it stops halfway, that is fine: click again and it carries on.
3. Open [Operator › Voice](app:character/voice) and click a line in the “Audio Log”. Or type a line in “Preview Line” and click “Preview”.

When “Ready” shows under “Voice interface” and you hear her, you are done. No restart is needed. The first line is a little slower, because the model has to load first.

![“Voice interface” set to Breeze with “Ready” below it; the run mode is “Built In”](../../images/voice-settings.webp)

> [!TIP]
> When memory or graphics memory is tight, switch to “Compact” in [Voice model](app:features/voiceModelSource). For how to choose among the three models, see [Breeze Voice](breeze-voice.md).

## Talk to her

The first time, you need to set a few things up. After that you do not:

1. On a Mac, go to [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms) and turn on “Input Monitoring”. If you do not want to give this permission, change [Hold to Talk](app:features/hk_ptt) to an ordinary key combination.
2. Press {key:hk_ptt} once. On a Mac, the system asks whether to allow the microphone. Choose Allow. **Nothing is recorded this time.** Windows does not ask with a pop-up: if the microphone is already allowed, this press goes straight to the download prompt in step 3. If it says “No Microphone Access”, go to Windows “Settings › Privacy & security › Microphone” and turn on the three switches “Microphone access”, “Let apps access your microphone” and “Let desktop apps access your microphone”.
3. When the app asks you to download the speech recognition model, click Download.

After that, there are five ways to talk. The first three send what you said straight to her. The last two write it into the input box at the cursor and keep the text, quote and attachments already there; edit it if you like, then press Return to send it all together:

| Way | How |
| --- | --- |
| Hold to talk | Hold {key:hk_ptt}, speak once “Recording” appears, and let go to send |
| Tap to talk | First set a shortcut in [Tap to Talk](app:features/hk_talk). Press once to start; when you stop talking for a moment it sends by itself. Press again to send right away, or press Esc to cancel |
| With the mouse | Hold the pointer over her for 0.3 seconds, then press and hold the “Hold to talk” button that appears. A quick click instead starts on the first click and sends on the next |
| On the Chat page | Press and hold the microphone next to the input box, speak, and let go to write it into the box |
| In [Quick Input](../her/quick-input.md) | Click the microphone to start, and click it again to write it into the box |

If you hold while she is speaking, she goes quiet; once you speak, she drops that answer and listens. If you say nothing, or only used the key for another shortcut, she says the cut sentence again and goes on. A short press alone (under 0.3 seconds) is not speech: it only stops her. While the microphone cannot be used, holding does not interrupt her.

Speech recognition understands Chinese, English and Japanese. On a Mac it listens for one language at a time: the language she replies in, or the Display Language if that is not decided yet. To speak another language, switch to it in [Reply Language](reply-language.md) first. The first switch downloads the recognition model for that language. On Windows you can mix all three.

> [!NOTE]
> When [Read My Screen](../sense/screen-reading.md) is on, the first three ways also send her the content of your front window at that moment, so you can simply ask “What does this button do?”.

## Which voice to use

Choose in [Features › Voice › Voice interface](app:features/voiceProvider). All Operators share it.

| Voice interface | Good for | Languages |
| --- | --- | --- |
| **Breeze** (default) | Most people | Chinese, English |
| **GPT-SoVITS API** | Hearing Japanese, or a voice you trained yourself | Chinese, Japanese |
| **OpenAI-Compatible API** | Using an online voice service, or one you already have | Depends on the service |
| **Lip Sync Interface** | Hosting your own service for the most accurate lip sync | Depends on the voice style |

The first two can use “Built In”, with nothing to host yourself. When you change the interface, the background service restarts by itself after about a second, and the new interface is ready.

### Use an online voice service

Any online service that offers an OpenAI-compatible voice API (`/v1/audio/speech`) connects the same way:

1. In [Voice interface](app:features/voiceProvider), choose “OpenAI-Compatible API”. Set “Run Mode” to “Address”, enter the provider’s web address without a path (for OpenAI, `https://api.openai.com`; a trailing `/v1` is also fine and is removed when you save), and click “Save” next to it.
2. Paste the key from the provider into “API Key” and click “Save”.
3. Click “Choose a Voice” and enter the model and the voice in the Operator’s “Voice Style”; they are saved as you fill them in. OpenAI models include `tts-1` and `gpt-4o-mini-tts`, and voices include `alloy` and `nova`. For other providers, see their documentation.

Before a voice is chosen, “Test” checks only that the address can be reached. “No voice chosen” means the address answered; the key is only verified when you test again after choosing a voice. “No API Key saved” or “Invalid token” means you should paste the key again.

Every line she says is sent to that provider, and you pay by its price list.

To hear Japanese, choose the GPT-SoVITS API with “Built In”. The voice engine (a few dozen MB) does not come with the app: the first time, you are asked to download it, and the switch happens by itself once it is installed. Then download the base model of about 2.6 GB. The Operator pack must include reference audio in that language. Without it, it says “This Operator has no reference audio yet”. Reference audio you upload yourself is used only by Breeze.

With its “Built In” mode there is one more row, “Synthesis Mode”. “Fast turbo” (default) starts speaking sooner. “Detailed dev” works out each line in more detail but is slower, and the first time it downloads about 0.8 GB more.

## Common settings

| Setting | What it does | Default |
| --- | --- | --- |
| [Operator Voice Output](app:features/mute) | When off, only text is shown, and what she is saying stops at once | On |
| [Voice Volume](app:features/voice_volume) | Takes effect from the next line | 100% |
| [Sound Output](app:features/soundOutput) | Where her voice, footsteps and dance music play; when it is not connected, the system default is used until it is back | System default |
| [Microphone](app:features/micDevice) | Which microphone to use; when it is not connected, the system default is used | System default |
| [Sounds in Speech](app:features/voiceInlineSounds) | Breeze adds laughs and sighs to what she says | On |
| [Free the Voice Model When Idle](app:features/voiceUnload) | How long without speech until the memory of the voice model is freed; you can also keep it loaded | After 5 minutes |
| [Emotion Strength, Loudness Adjustment](app:character/voice) | In “Voice Style”, set for each Operator | 1.5, 0 |

When you change the main “Voice” switch or the interface, the background service restarts by itself. Wait a few seconds. Other changes take effect at once.

## Things to know

- **Which language she speaks**: when Reply Language is “Follow the Chat”, she answers in the language of her current voice style, whatever language you type in. To fix one language, see [Reply Language](reply-language.md).
- **After you hide her**: when you ask her something, she still speaks. What she says on her own, and reminders, appear only as text.
- **No load while she is quiet**: the voice model loads when she is about to speak, and after 5 minutes without speech its memory is given back. The first line after that is a second or two slower. Change the time in [Free the Voice Model When Idle](app:features/voiceUnload).
- **If speech cannot be made, there is only text**: she does not switch to the system’s own reading voice.
- The Breeze model is for non-commercial use only.

## Common questions

**Text but no sound**: see what status shows under [Voice interface](app:features/voiceProvider).

| It says | What to do |
| --- | --- |
| Breeze voice model not installed yet | Click “Download”, or import a `.gguf` file you already downloaded |
| This Operator has no reference audio yet | In “Voice Style” on [Operator › Voice](app:character/voice), upload an audio file of 2 to 30 seconds and enter exactly what it says |
| Breeze doesn’t support this language yet | This voice style is Japanese. Switch to the GPT-SoVITS API |
| Service unavailable, Connection lost, or Response timed out | The service you host is not running or too busy. Check the service, then click “Reconnect” |
| Invalid token | Enter the token again. When you change the address, the old token is cleared |
| No voice chosen for the OpenAI-compatible interface yet | Click “Choose a Voice” and enter the model and voice in “Voice Style” |

**It keeps failing and gives no reason**: most likely there is not enough memory or graphics memory. Switch to the “Compact” model, or close other programs that use graphics memory.

**Nothing happens when I hold to talk**: on a Mac, first check that the system is macOS 26 or later, then check that “Input Monitoring” is granted. If it says the shortcut could not be registered, choose a different key.

**No speech recognized**: check in [Microphone](app:features/micDevice) that the right one is chosen.

**The model download failed**: in [Model Download Source](app:features/voiceModelSource), switch to the mirror, then click “Retry”.

If it still does not work, see [She Doesn’t Talk or Has No Sound](../trouble/no-voice.md).

## Next

- [Breeze Voice](breeze-voice.md): change her voice style, tune emotion, choose a model.
- [Read My Screen](../sense/screen-reading.md): talk and point at the screen at the same time.
- [Reply Language](reply-language.md): fix the language she answers in.

<!-- web -->

## Host your own voice service

Most people do not need this section: the built-in Breeze and GPT-SoVITS need no hosting (the GPT-SoVITS engine downloads at first use). Read on if you want speech made on another computer with a graphics card, or if you already have a voice service.

### Choose a service

| Voice interface | What to host | Default address | Token? |
| --- | --- | --- | --- |
| Breeze | `breeze-server` from [Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp) | `http://127.0.0.1:8090` | No |
| GPT-SoVITS API | `api_v2.py` from [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) | `http://127.0.0.1:9880` | No |
| OpenAI-Compatible API | For example [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) | `http://127.0.0.1:8880` | Optional |
| Lip Sync Interface | The service that comes with this project, see [Deploy a Voice Service](../../guides/tts-deploy.md) | `http://127.0.0.1:9888` | Required |

> [!WARNING]
> The Breeze and GPT-SoVITS services have no token: anyone who can connect can use them. Let them listen only on `127.0.0.1`. When they run on another computer, use the `ssh` forward below. Do not open the port directly.

### Step 1: Start the service

**Breeze**. Download the Windows or Linux version from its [releases page](https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases), then download a `.gguf` model. Its own default port is 8080. Change it to 8090, which the app uses:

```bash
breeze-server breeze-tts-2-q8_0.gguf --port 8090
curl http://127.0.0.1:8090/health
```

When the second command returns `"status":"ok"`, it is running. The releases page has no Mac version. On a Mac, use the built-in one.

**GPT-SoVITS**. After installing it as its instructions say, run this in its folder:

```bash
python api_v2.py -a 127.0.0.1 -p 9880
curl -i http://127.0.0.1:9880/control
```

When the second command returns 400 and `command is required`, the service is running. This is normal.

**Kokoro-FastAPI**. After installing Docker, run one of these, depending on whether you have an NVIDIA graphics card:

```bash
docker run --gpus all -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-gpu:latest
```

```bash
docker run -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
```

Check with `curl http://127.0.0.1:8880/v1/models`. Do not remove the `127.0.0.1:` in the command. Without it, other computers on your local network can connect too.

### Step 2: Connect in the app

1. In [Voice interface](app:features/voiceProvider), choose the matching option.
2. If there is a “Run Mode”, choose “Address”. Fill it in and click “Save”. The background service restarts by itself.

| How to connect | When to use it | What to fill in |
| --- | --- | --- |
| Address | The service runs by itself and the app only connects | Address |
| Address, then “Local Command” under “Advanced” | You want the app to start the service | Start command, working folder, a `127.0.0.1` address |

3. If the service has a token, enter it in “Token” (for the OpenAI-Compatible API it is called “API Key”) and click “Save”. If there is no token, leave it empty.
4. Click “Test” next to “Test Connection”. When you see “Passed” and the time to first audio, it is connected. This step only tests the connection and synthesis and plays no sound; to hear the voice, use “Preview” as in step 3.

`http://` works only for this computer, the local network, `.local` and Tailscale addresses. Every other address must use `https://`. When the service runs on another computer and you do not want to open a port, run `ssh -N -L <port>:127.0.0.1:<port> <that computer>` in a terminal, keep it open, and set the address to `http://127.0.0.1:<port>`.

### Step 3: Choose a voice for each Operator

Fill it in under “Voice Style” on [Operator › Voice](app:character/voice); it is saved as you fill it in. For everything except Breeze, **if you skip this step she only shows text**.

| Voice interface | What to fill in |
| --- | --- |
| Breeze | Nothing. It uses the Operator’s own reference audio |
| GPT-SoVITS API | GPT weights, SoVITS weights, a reference audio and exactly what it says. Write paths as they are **on the computer the service runs on** |
| OpenAI-Compatible API | Model and voice, for example `kokoro` and `af_heart` for Kokoro, or `tts-1` and `alloy` for OpenAI |
| Lip Sync Interface | Import an `.endfield-voice` voice style pack |

When it is filled in, click a line in the “Audio Log” (or type a line and click “Preview”). When you hear her, you are done.

With an outside service, every line she says is sent to that service. An outside Breeze also receives the reference audio.
