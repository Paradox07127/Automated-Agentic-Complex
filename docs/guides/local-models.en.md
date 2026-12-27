# Local Models & External AI Engine Quick Setup

Want to avoid using cloud quota on every chat, or to run inference offline on this computer or your local network? The built-in **Pi** engine works out of the box with **Ollama**, **LM Studio**, and any OpenAI-compatible endpoint—and you can also bridge local **Claude Code**, **Codex**, or **ACP** agents.

## Hardware Baseline

- **Everyday chat (7B–9B quantized)**: 16 GB unified memory (Apple Silicon) or 8 GB VRAM GPU.
- **Screen reading, tool calling & complex planning (14B–32B)**: 32 GB unified memory or 16–24 GB VRAM GPU.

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

3. Open **Settings › AI Engine**, select the engine Pi, choose **Compatible API** under **Model provider for Pi**, enter `http://127.0.0.1:11434/v1` in **Self-Hosted Model API (OpenAI-Compatible)** and click **Save** (an address on this computer or the local network needs no key).
4. The background service restarts by itself; then click **Refresh List** to pick your model, and run **Test Connection**. The test does not check tool calling, so also say something to the character.

> [!WARNING]
> A local model needs a context length of at least 16384, or the character notes and tool descriptions do not fit. Ollama picks its default from your VRAM: 4K below 24 GB, 32K from 24 to 48 GB, and 256K from 48 GB up, so a machine with 8 GB VRAM gets only 4K and you must raise it yourself: in the Ollama app’s settings, set Context length to 16384 or more, or start it with `OLLAMA_CONTEXT_LENGTH=16384 ollama serve`. When the notes do not fit, Ollama shows no error and simply drops the beginning, and she talks as if she had no character at all. **Test Connection** shows under its result how many tokens the model can read at once right now.

## Option 2: LM Studio

1. Download a model in LM Studio and start **Local Server** on default port `1234`.
2. In **Settings › AI Engine**, choose **Compatible API**, enter and save the address `http://127.0.0.1:1234/v1`, refresh the models and pick one, and test.

## Option 3: Reuse Local Claude Code / Codex / ACP

If **Claude Code**, **Codex**, or another ACP-compatible agent is already installed and signed in on your machine, you do not need to enter an API Key:

1. Open **Settings › AI Engine**.
2. Click the card of the external AI engine; it applies at once.
3. Claude Code and Codex use the sign-in from the terminal, or another one on the account row; an ACP agent signs in its own way.
