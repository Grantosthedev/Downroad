---
name: run-app
description: Runs, reruns, or drives the Downroad Electron app. Use when the user says "run", "run app", "start app", "rerun", or "restart app", or when a UI change needs to be exercised in the real window.
---

# Run App

The dev app shares settings, projects, history, and the yt-dlp binary with the installed Downroad, and only one copy can run at a time.

## Start

1. Check for a running copy: `pgrep -fl "Downroad.app|Youtube-Converter/node_modules/electron"`.
2. If the installed app is running, ask the user before quitting it. It may have active downloads.
3. Start in the background, from the project root:

```bash
npm start -- -- --remote-debugging-port=9333
```

Both `--` are required. The first goes to npm, the second to `electron-forge`.

## Drive

```bash
node .claude/skills/run-app/scripts/cdp.js "document.title"
node .claude/skills/run-app/scripts/cdp.js "document.querySelector('#urlInput').placeholder" /absolute/path/shot.png
```

The first argument is JavaScript evaluated in the renderer. The optional second argument saves a screenshot. Read the screenshot before reporting on the UI.

- The URL bar is `#urlInput`. `input[type=text]` matches the hidden project field first.
- Real data is in the app. Do not create projects, clear history, or change settings unless the task needs it, and restore them after.
- A real download writes to the user's folder and history. Ask first.

## Stop

```bash
pkill -f "Youtube-Converter/node_modules/electron"
```

Exit code 15 GPU and network service errors in the log after this command are from the kill, not the app.

## Report

Say what was exercised and what was not. Launching the window does not verify a download.
