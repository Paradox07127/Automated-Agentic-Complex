# Documentation Index

[简体中文](README.md) · [Project README](../README.en.md)

This directory holds public, current-state documentation organized into end-user guides, architecture & contracts, and source development.

## Using the App

- [User manual](manual/README.en.md) (First Steps in English, the other groups in Chinese so far): grouped by what you want to do; what each feature does, where it is, how to turn it on, what happens then, and the first steps for common problems.
- [Features](features.en.md): what each of the 15 features does, what it needs, and whether it is on by default.
- [Product guide](product.en.md): control panel pages, all 15 modular plug-ins, desktop interaction, AI Engines, memory, voice, privacy, and troubleshooting.
- [Components and installation](components.en.md): bundle components, installation and upgrades, missing-component behavior, and downloadable components.
- [Importing external motion](guides/motion-import.en.md): VMD, BVH, glTF, GLB, VRMA, and FBX import and retargeting limits, MMD project import, and desktop window-edge interactions.
- [Deploying the voice service](guides/tts-deploy.en.md): self-hosting the GPT-SoVITS lip-sync voice service, uploading voice packs, and URL/SSH/local connections.
- [Browser extension](guides/browser-extension.en.md): Chrome MV3 tab status, opt-in page text, privacy boundaries, and setup steps.
- [Troubleshooting](troubleshooting.en.md): where the logs and error records are and their format, reading a turn's trace, copying diagnostics, steps by component, and every error code.

## Architecture & Contracts

- [Repository and runtime architecture](architecture/overview.en.md): public directory layout, process topology, external services, and release structure.
- [Electron shell and platform helper](architecture/shell.en.md): main process, transparent desktop overlays, `ac-helper`, privacy and computer-use rules, hotkeys, and Windows specifics (the 3D renderer is a closed-source component not included in the public repository).
- [agentd daemon](architecture/agentd.en.md): Python package layering, character sessions, swappable AI Engines, built-in `gsv.cpp` voice engine, downloadable components, and observation briefs.
- [Web UI](architecture/web-ui.en.md): React frontend layout, visual guidelines, URL demo states, fake bridge, and automated checks.
- [Tool gateway and authorization](architecture/tool-gateway.en.md): approval policies, computer-use execution rules, leases, and revocation.
- [Character packages, motion generation & mocap](architecture/characters.en.md): character package tooling, native bundle format, text-to-motion generation service, and video motion capture service.
- [External motion generation service](architecture/motion-provider.en.md): the SOMA-30 HTTP motion generation service contract, the constraint format, and character motion calibration.
- [Speech synthesis service](architecture/voice.en.md): external GPT-SoVITS service endpoints, voice-pack format, lip-sync cues, and cancellation, plus the default local Breeze engine.

## Development

- [Development guide for coding agents](agent-guide.en.md): a map for coding agents and new contributors: process map, build and test commands per component, the Dev Console, hard rules, and where troubleshooting starts.
- [Development](development.en.md): public source setup, local Dev Console, component build and test commands, Windows builds, macOS hot-deploy (`dev_deploy.py`), and verification gates.
- [Harness runtime packaging](../tools/release/README.en.md#harness-runtime): bundled Pi runtime and lockfiles (Codex, Claude Code, and ACP use local installations).
