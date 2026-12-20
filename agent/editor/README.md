# Agentic Complex Settings Review

With this optional VS Code extension, the desktop companion can propose a small change to the local user settings shown in your editor. In a trusted window, open **Preferences: Open User Settings (JSON)**, then make your request in the live collaboration panel. Review the exact fields and values, including any nested changes, before approving them.

Only the local settings document for this profile is eligible. Workspace files, unsaved edits, duplicate keys, unsupported types, unregistered extension options and changed selections stop the operation. The editor makes one edit and checks the saved values. If it cannot verify the save, check the document before trying again.

While the settings document is open the extension listens for a one-use request from the local companion. It sends the companion names, types and descriptions of settings from the installed editor. The companion selects public definitions for the model. Values in the preview stay local. As with any shared window, the live screen itself can show private information. Hide secrets before sharing. No editor file path is selected by the model.

This extension has no separate model or API key. If the connection is unavailable, you can still ask for guidance.

## Checking the local connection

`npm test` exercises the ticket and socket with an explicit file notification. It also disconnects during settings reads and edits to check that cancelled requests cannot overwrite a newer session or save a change. Use `npm run test:watcher` to include the operating system’s file notifications and the companion’s four-second response deadline. Both commands use a temporary settings file.

## Local build

With Node.js and the VS Code extension packaging tool installed, run `npm ci`, `npm test`, then `vsce package` in this folder. In VS Code use **Extensions: Install from VSIX** to select the resulting file. Reload VS Code when prompted. Use the Extensions view to disable or uninstall it.
