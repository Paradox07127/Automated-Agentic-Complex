# Local Models & External AI Engine Quick Setup

Prefer local inference without cloud API billing, or want to reuse your existing coding CLI? The built-in **Pi** engine works out of the box with **Ollama**, **LM Studio**, and any OpenAI-compatible endpoint—and you can also bridge local **Claude Code**, **Codex**, or **ACP** agents.

## Hardware Baseline

- **Everyday chat (7B–9B quantized)**: 16 GB unified memory (Apple Silicon) or 8 GB VRAM GPU.
- **Screen reading & tool calling (14B–32B)**: 32 GB unified memory or 16–24 GB VRAM GPU.

These figures cover the model alone, not local Breeze voice (the Standard model takes about 3.8 GB memory / 4.7 GB VRAM) or a long context (64000 tokens needs several GB more). With 8 GB VRAM or 16 GB memory, switch the voice model to Compact or use a remote voice, and lower the context length (but not below 16384).

> [!TIP]
> Pick a model with solid function/tool-calling support (e.g. `qwen2.5:14b`, `qwen3`, `llama3.3`) so the character can use memory, self-guided docs search, and screen guidance tools reliably.

## Option 1: Ollama (Recommended, ~2 min)

1. Install Ollama from [ollama.com](https://ollama.com).
2. Pull a tool-capable model and start the local server:

```bash
ollama pull qwen2.5:14b
ollama serve
```

3. Open **Settings › AI Engine**, choose **Compatible API** in Step ②, and click **Use Ollama** under Local Model Presets (`http://127.0.0.1:11434/v1`, local keyless mode).
4. Click **Apply** at the bottom (the backend restarts by itself), click **Refresh List** to pick your model, click **Apply** again, and run **Test Connection**. The test does not check tool calling, so also say something to the character.

> [!WARNING]
> A local model needs a context length of at least 16384, or the character notes and tool descriptions do not fit. Ollama picks its default from your VRAM: 4K below 24 GB, 32K from 24 to 48 GB, and 256K from 48 GB up, so a machine with 8 GB VRAM gets only 4K and you must raise it yourself: in the Ollama app’s settings, set Context length to 16384 or more, or start it with `OLLAMA_CONTEXT_LENGTH=16384 ollama serve`. When the notes do not fit, Ollama shows no error and simply drops the beginning, and she talks as if she had no character at all. **Test Connection** shows under its result how many tokens the model can read at once right now.

## Option 2: LM Studio

1. Download a model in LM Studio and start **Local Server** on default port `1234`.
2. In **Settings › AI Engine**, choose **Compatible API**, click **Use LM Studio** (`http://127.0.0.1:1234/v1`), apply, refresh the models and pick one, apply again, and test.

## Option 3: Reuse Local Claude Code / Codex / ACP

If **Claude Code**, **Codex**, or an ACP agent is already installed and signed in on your machine:

1. Open **Settings › AI Engine** and click **Change AI Engine** in Step ① **Who Answers**.
2. Select the external AI engine and apply (turning on the **External AI Engines** plug-in the first time requires a backend restart; switching AI engines afterward applies live).
3. For Claude Code and Codex, choose **Reuse Local CLI Sign-In** or **Sign In Within the App** under **Account Source**; an ACP agent signs in its own way.
