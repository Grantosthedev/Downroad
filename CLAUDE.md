# Downroad handoff

macOS Electron app. Downloads YouTube, Instagram (reels, carousels, photos), and TikTok. Clip ranges, quality picker, projects, history, auto-update. Product name is Downroad. Local folder is still `Youtube Converter App/Youtube-Converter`. GitHub repo is `Grantosthedev/Downroad`.

This file is the working brief. Cursor rules in `.cursor/rules/` do not load in Claude Code. Follow them anyway. Read `VOICE_GUIDE.md` before changing any user-facing string. Read `.cursor/rules/design-system.mdc` before changing CSS or UI: its light-mode table and component specs are not repeated here. Where `.cursor/rules/versioning.mdc` says to bump on every change, this file wins: bump only when asked.

## Current state

- Version: `1.7.1` in `package.json`. That field is the only version. Electron reads it with `app.getVersion()`.
- Check `git tag`, `gh release list`, and `gh pr list` for the current state. PR #11 is an older phone design that Phone Access replaced.
- Website: https://grantosthedev.github.io/Downroad/ (source in `docs/`, deployed by `.github/workflows/pages.yml`).
- Releases: https://github.com/Grantosthedev/Downroad/releases/latest

Do not start a release, bump the version, commit, or push unless the user asks.

## What shipped recently

| Version | What it actually did |
|---|---|
| 1.7.1 | YouTube recovery no longer ends in 360p, Shorts match the chosen quality, and engine update failures no longer block downloads. |
| 1.7.0 | Phone Access. See that section. |
| 1.6.1 | Instagram photos save at full size. `display_uri` is a 640px preview, and candidates have no `width`, so `bestImageUrl` reads the size from the `stp` token. |
| 1.6.0 | Public X videos. |
| 1.5.6 | Instagram Reels download as video. Share links, profile links, and `/reel/` links. Missing video file errors instead of saving the cover photo. |
| 1.5.5 | YouTube recovery is automatic. Local PO-token provider (`bgutil`) starts in the background and retries. No cookie UI, no account connect. TikTok video downloads fixed. TikTok photo slideshows are still unsupported. |
| 1.5.4 | Earlier YouTube session UX. Superseded by the automatic provider. Do not bring the manual session UI back. |
| 1.4.6+ | Sentry in the main and renderer processes. Scrub events in `src/sentry-report.js`. |

## How to work

```bash
npm install          # postinstall downloads yt-dlp and builds the Sentry renderer bundle
npm start            # dev app. Single instance: quit a running Downroad first. Ask before killing the installed app.
npm test             # node:test
npm run check        # syntax check
npm run verify       # sentry build + syntax + runtime assets + tests. Run this before calling work done.
```

`bin/` is gitignored. `npm install` fills it: `yt-dlp_macos`, `deno`, `bgutil-pot`, `yt-dlp-plugins`, `runtime-manifest.json`. Release CI requires arm64.

UI changes cannot be verified in a browser. Run the Electron app and exercise the flow with the `run-app` skill (`.claude/skills/run-app/`). The dev app uses the same `~/Library/Application Support/Downroad` as the installed app: real settings, projects, and history, and launching it can self-update the shared yt-dlp. Renderer is one file: `src/renderer/renderer.js` (about 6,000 lines). Search before editing. Do not split it unless asked.

## Architecture

Vanilla Electron. No React. UI is `src/renderer/index.html`, `styles.css`, `renderer.js`.

```
renderer.js  --preload api-->  main.js IPC  -->  ytdlp.js | media-fetcher.js | updater.js
```

`src/preload.js` exposes `window.api`. Add a channel in all three places: `ipcMain.handle` in `main.js`, the bridge in `preload.js`, and the caller in `renderer.js`.

| File | Job |
|---|---|
| `src/main.js` | Window, IPC, `electron-store`, download orchestration, auto-update, history, projects |
| `src/ytdlp.js` | yt-dlp args, progress, clip cutting, QuickTime/AAC compatibility, Instagram video-vs-photo detection, error diagnosis |
| `src/media-fetcher.js` | Instagram GraphQL, embed, og:tags, remote doc IDs, image download. yt-dlp fallback via `setYtdlpFetcher` |
| `src/youtube-recovery.js` | Lazy localhost PO-token server. Retries `access_forbidden`, `login_required`, `po_token_required`, `sabr_only` |
| `src/updater.js` | yt-dlp self-update and app version check |
| `src/utils.js` | URL detect/normalize, paths, ffmpeg/yt-dlp binary lookup, filename sanitize |
| `src/app-update-state.js` | Pure update-state reducer. Test it when touching update UX |
| `config/instagram-config.json` | Live Instagram tokens. Apps fetch this from `main` within 24h. Pushing this file fixes Instagram without a release |

Settings live in `electron-store` (`src/main.js` defaults): `downloadPath` (`~/Downloads/YT Clips`), `quality` (`best`), `autoPaste`, `showInFinder`, `instantDownload`, `mode` (`unhinged`), `theme` (`auto`), `projects`, `projectHues`, `projectSubfolders`, `activeProject`, `downloadHistory`.

Download path: renderer calls `start-download` or `download-image`. Main resolves the project subfolder, runs yt-dlp or the image downloader, writes history, optionally reveals in Finder. Max 5 concurrent downloads (`MAX_CONCURRENT` in `renderer.js`).

YouTube info/download goes through yt-dlp with the Deno JS runtime. On a recoverable YouTube error, `createYoutubeRetry` updates yt-dlp if it can, starts the bgutil provider, and retries with other clients. Provider lifecycle is in `youtube-recovery.js`. Kill it on quit via `stopYoutubeRecovery()`.

Instagram order: normalize the URL (share links and profile links must become a canonical shortcode), try GraphQL with remote doc IDs, then embed/og, then yt-dlp. A Reel URL must stay a video. Cover-photo classification is a recurring bug. Relevant functions: `normalizeInstagramURL`, `isInstagramReelUrl`, `chooseInstagramVideoUrl`, `detectMediaType`, `isUsableMediaResult`.

Auto-update uses Squirrel.Mac against `update.electronjs.org/Grantosthedev/Downroad/...`, with a GitHub Releases fallback. Do not clobber a `downloaded` state with a later "up to date" check. Packaged updates only work in a signed build, not `npm start`.

## Phone Access

Lets iPhones, Androids, and friends' phones use the app through the owner's Mac. Nothing to install on the phone, no accounts, no App Store app, no hosted backend. The phone and Mac talk directly over WebRTC. Do not bring back Tailscale or another tunnel.

1. The invite (QR or link) opens a static page at `grantosthedev.github.io/Downroad/phone/`, with a random code in the `#fragment`.
2. Both sides derive a private meeting room and key from the code (`roomFromCode`) and find each other through public Nostr relays, using `trystero`. Each invite has its own room, so friends never meet each other.
3. `src/phone-link/protocol.js` carries web requests over the data channel. On the Mac, a hidden window (`phone-link/bridge.js`) passes `/api/` requests to `src/phone-access.js`, an Electron-free HTTP server on `127.0.0.1:48273`. `main.js` injects the download functions and stores only a hash of each code.

About 10 to 25% of networks, mostly cellular, refuse direct connections. The phone says so (`blocked`). The fix is a TURN relay, which only the phone page needs, so it can be added without an app release.

The phone page is the desktop UI. `scripts/build-phone-site.js` builds it from `src/renderer`, and `pages.yml` deploys it from `main`. It is newer than some people's Mac app, so never break an existing `/api/` route or message type. `link.js` and `bridge.js` in `src/renderer/phone/` are generated: edit `src/phone-link/` and run `npm run build:phone`.

`phone/web-api.js` is the browser implementation of `window.api`. Any new `window.api` method used by `renderer.js` needs a matching entry there. Phone-only CSS goes in `phone.css` under `html.phone-web`.

To try it before the page is published, set `DOWNROAD_PHONE_PAGE` to any https address that forwards to port 48273. The app's own server also serves the page.

Saving: the phone fetches the finished file first, then a tap opens `navigator.share`, because Safari only allows it right after a tap. Over 256 MB falls back to Files. Android skips the share sheet and downloads directly, which lands in the gallery. Everything waiting goes in one save sheet: a new sheet must never replace one that is waiting, or those files are lost. The renderer calls the phone-only `finishCarousel` when a carousel is done. iOS drops background pages, so unsaved downloads are kept in `downroad.pending` and picked up on load, and a cut transfer resumes with a `Range` request.

Phone Access only works while the app is running, so closing the window does not quit the app when it is on. Turning it on also makes the packaged app open at login, without a window. When the Mac is off, the phone page keeps links in `downroad.later` and downloads them the next time the page is open and the Mac answers. Never trust a save path, or any host outside the allowlists, from a phone. Friends must never see the owner's projects, history, folders, or settings.

## Release

Full steps are in `RELEASING.md`.

1. Bump `package.json` `version` after the user-facing change is done. Patch for fixes, minor for features, major for breaking saved data. Skip bumps for refactors, docs, and WIP.
2. Update `RELEASE_NOTES.md` and commit it.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
4. `.github/workflows/release.yml` verifies the tag matches `package.json`, verifies arm64, signs, notarizes, and publishes the ZIP (auto-update) and DMG.

`.env` holds Apple signing and `GITHUB_TOKEN`. Never commit it, never print it. Local `npm run publish` from a restricted terminal often fails to build the DMG. CI is the path that ships.

## UI rules

These are enforced. Breaking them is a bug.

**Voice.** Three modes, switched in Settings. Default is Unhinged. `t(str)` maps an unhinged source string through `PROFESSIONAL_STRINGS` and `DIABOLICAL_STRINGS` in `renderer.js`. Main-process notifications use `nt(unhinged, professional, diabolical)`. Add all three when you add copy. Professional is plain. Diabolical is the same joke turned up, still inside the hard limits.

Unhinged is blunt and chaotic, not a constant insult. Insults on roughly 10-20% of lines. Never hide the actual error. Never joke on metadata labels (`Source`, `Channel`, `File`, `Size`). No slurs, no sexual content, no threats. No em dashes in UI text. Use `:`, ` · `, or `.`. Empty placeholder is `-`.

Stable strings, do not rewrite without a reason:

- Placeholder: `Hurry up and paste a link, my ninja`
- Download button: `Download This Shit`
- Ready hint: `Ready: click Instant Download`
- Quit dialog: `Active Downloads, Fam`
- Complete title: `Done, you lucky bastard!` (`VOICE_GUIDE.md` and `voice.mdc` still list the old `Done, You Lucky Mother Fucka!`, which is no longer in `src/`)
- Failed title: `What the Helly! Download Failed`

Full map: `VOICE_GUIDE.md`.

**Visual.** CSS variables only. Never hardcode hex in new CSS. Tokens: `--red-dark`, `--red-bright`, `--yellow-dark`, `--yellow-bright`, `--grey-muted`, `--white`, `--color-error`, `--color-success`, `--color-warning`, `--radius-pill` (45px), `--radius-card` (18px), `--radius-sm` (10px). Font is Ligconsolata Bold. Base 14px.

Icons are Hugeicons rounded stroke only. In JS: `icon('icon-name', 'ui-icon')`. No emoji, no unicode symbols, no inline SVG.

Light mode is the `html.light-mode` class from `applyTheme()` in `renderer.js`. All light overrides go at the bottom of `styles.css` as `html.light-mode .selector`. Never `@media (prefers-color-scheme: light)`. Never `color: var(--white)` on a `--red-dark` surface in light mode. Project pills use `--proj-light-bg` / `--proj-light-text` from `projectColors()`.

Animate with `scale`, `translate`, `opacity`, `box-shadow` only. No glow, blur, or gradients on controls.

**Truncation.** User-facing titles use middle truncation, Finder style. Dynamic widths: `observeQueueTitle(el, fullTitle)` and `unobserveQueueTitle` on removal. Fixed dialogs: `midTruncate(str, maxLen)` then `escapeHtml`. Budgets: queue and history titles 65, compact history 50, dialogs 55-60, Instagram captions 80. Do not end-truncate with `slice`. Do not truncate badge labels or strings stored in history.

## Tests and landmines

Tests are `test/*.test.js`, run with `node --test`. Add a test next to the module you change. Pure logic belongs in the small modules (`utils`, `app-update-state`, `ytdlp` helpers, `media-fetcher`, `youtube-recovery`), not buried in `main.js`.

Known failures that have already shipped once:

- Reel saved as a JPEG because the cover image won format detection.
- Instagram "copy link" (`/share/...`) failed while the URL-bar `/reel/...` link worked. Normalize before fetch.
- Instagram GraphQL `doc_id`s die every few weeks. Update `config/instagram-config.json` on `main` before cutting an app release.
- YouTube 403 / "sign in" is the PO-token path. Do not add a cookies or "connect YouTube" screen.
- YouTube limits some clients to one 360p file (format 18). `mweb` was the only recovery client, so every recovered video was 360p. Only the last retry may accept format 18. Check each client's real maximum with `yt-dlp -F` before changing the lists in `youtube-recovery.js`.
- Falling back to a lower quality used to save it as the user's setting, so one bad video lowered every later one. Never save a fallback.
- Never compare quality by height alone: a 1080p Short is 1920 tall. Use `qualityTier`.
- A background update check used to wipe a downloaded update. `selectAppUpdateState` must keep `downloaded`.
- Bundled `deno`, `bgutil-pot`, and yt-dlp must be signed inside the app or notarization fails (`scripts/sign-bundled-runtimes.js`).
- `bin/runtime-manifest.json` architecture must be `arm64` or the release workflow fails.

## User preferences

- Commit only when asked. Match recent commit style: one sentence, why over what.
- Do not push unless asked.
- Investigate before editing. This codebase has repeat bugs. Read the previous fix in git before rewriting it.
- Keep diffs tight. Do not refactor `renderer.js` or `main.js` on the way past.
- Say what you ran. If the Electron window was not exercised, say so.
