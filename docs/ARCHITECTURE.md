# Architecture

```
 Browser / TV browser                         this computer
 ──────────────────────  HTTP(S)  ┌──────────────────────────────────────────────────────────┐
  Next.js UI (React)  ──────────▶ │ server.mjs  (Node 22)                                    │
                                  │   • listening address from config (127.0.0.1 by default) │
                                  │   • sets x-notflix-peer from the socket, local-only gate │
                                  │   • moves to a new port when the owner changes it        │
                                  │  Next.js 16 app: pages, API routes, proxy.ts             │
                                  │   auth · profiles · setup · config · catalog (TMDB)      │
                                  │   debrid provider (Real-Debrid) · release search addons  │
                                  │   playback orchestrator · authenticated media relay      │
                                  └───────────────┬──────────────────────────────────────────┘
                                   X-Engine-Key + single-use ticket, 127.0.0.1:8421
                                  ┌───────────────▼──────────────────────────────────────────┐
                                  │ Media engine (.NET 10, ASP.NET Core minimal API)         │
                                  │   ffprobe → decision → Direct Play | HLS fMP4 via FFmpeg │
                                  │   hardware detection (tests) · sessions · cache janitor  │
                                  └───────────────┬──────────────────────────────────────────┘
                                                  │ HTTPS range reads
                                                  ▼
                                   Real-Debrid CDN (*.download.real-debrid.com)
      <data> folder: config/ secrets/ db/ logs/ run/ cache/   (see CONFIGURATION.md)
```

With remote access on, a managed Caddy (started and supervised by `server.mjs`) terminates HTTPS on
port 4469 and forwards to the web server only; see [REMOTE-ACCESS.md](REMOTE-ACCESS.md).

## Web application (`src/`, `server.mjs`)

| Area | Where |
|---|---|
| Entry / listening | `server.mjs` (custom Next.js server) |
| Request trust | `src/lib/install/request-trust.mjs`: which forwarding headers are believed; managed-proxy requests (per-start key); remote gate (no setup, no administration unless allowed, rate limits) |
| Remote access | `src/lib/install/remote-access.mjs` (settings, validation, generated Caddyfile), `proxy-supervisor.mjs` (install/verify Caddy, run it, certificate and listener checks), `/api/config/remote-access`, `src/components/settings/RemoteAccessPanel.tsx` |
| Installation core (plain ESM, shared with the CLI) | `src/lib/install/{paths,store,config,secrets,init}.mjs`, `runtime.ts` (cached accessors), `status.ts` (requirements, summary, engine status) |
| Request gate | `src/proxy.ts` — first-run redirect to `/setup`, local-only check, session required for `/api/*` except `/api/auth/*`, `/api/health`, `/api/setup/*`, `/api/config/*` (those authorize themselves) and signed media links |
| Setup and configuration API | `/api/setup/{status,unlock,owner,complete}`, `/api/config/{server,metadata,debrid,hardware,summary}`, `src/lib/config-access.ts` |
| Accounts | `src/lib/users.ts` (JSON store under `<data>/db`, cross-process lock), `src/lib/auth.ts` (scrypt, viewer, roles), `src/lib/session.ts` (signed cookies), `/api/auth/*`, `/api/admin/users`, `/api/user/*` |
| Catalog | `src/lib/tmdb.ts`, `/api/catalog`, `/api/play/episodes`, maturity filtering in `src/lib/maturity-server.ts` |
| Debrid | `src/lib/debrid/{provider,real-debrid,index}.ts` (interface + Real-Debrid), low-level client `src/lib/real-debrid-api.ts`, link resolution `src/lib/torrentio.ts`, `src/lib/source-candidates.ts` |
| Release search | `src/lib/play-resolve.ts` (queries enabled Stremio-compatible addons), ranking `src/lib/source-ranking.ts` |
| Playback | `src/lib/playback-orchestrator.ts` (`POST /api/playback/start`), `/api/playback/sources`, relay `/api/playback/[id]/[...path]`, `src/lib/media-engine/{client,registry}.ts` |
| Notifications | `src/lib/notifications/*`: per-profile store (`store.ts`), detection rules (`detect.ts`), background jobs (`jobs.ts`) and lease-based scheduler (`scheduler.ts`, started from `src/instrumentation.ts`), TMDB client with cache/spacing/retries (`tmdb-client.ts`), Web Push (`webpush.ts`, `subscriptions.ts`, `public/notflix-sw.js`); `/api/notifications` (list, read/dismiss), `/follow`, `/push`, `/status` (owner); bell `src/components/notifications`, history `/browse/notifications`, settings `src/components/settings/NotificationSettingsPanel.tsx`. See [NOTIFICATIONS.md](NOTIFICATIONS.md) |
| UI | `src/app/setup` (wizard), `src/components/setup` (panels shared with Settings), `src/app/settings`, `src/app/browse`, `src/app/watch/[id]`, `src/components/player` |

### First-run state machine

```
no owner, code unknown ──unlock(code)──▶ setup cookie ──PUT /api/config/server──▶ (server step)
          │                                    └──POST /api/setup/owner──▶ owner + session; code deleted
          ▼
owner session ──metadata (validated) ──debrid (validated) + sources ──hardware──▶ POST /api/setup/complete
          (refused until owner, TMDB, Real-Debrid, a source, engine, FFmpeg/FFprobe are all OK)
          ▼
setup.completed = true → /setup redirects away; /api/setup/* returns 409; Settings for changes
```

## Web ↔ engine contract (preserved from the original, extended)

- **Auth**: every engine request except `/health` carries `X-Engine-Key: <data>/secrets/engine-secret`.
- **Ticket** (`mintTicket`): `base64url(JSON{v,owner,exp(60s),nonce,src})` `.` `base64url(HMAC-SHA256)`; single use; `src` = `{kind:"url"|"file", url|path, provider:"real-debrid"|"sample", fileName, title}`.
- `POST /sessions {ticket, client, preferences, audioIndex, subtitleIndex, startSeconds}` → session view incl. a per-session `token` (kept server-side in the registry). Later calls send `X-Session-Token` and `X-Owner`.
- `GET /sessions/{id}`, `/status?position=`, `/metrics`, `/manifest?generation=`, `/segments/{gen}/{file}`, `/stream` (Direct Play, ranges), `/subtitles/{index}?from=`, `POST /seek`, `POST /tracks`, `DELETE /sessions/{id}`.
- `POST /probe {ticket}` → verified container/codecs/languages without starting a stream (source picker).
- `GET /capabilities[?refresh=true]` → original fields plus `platform`, `ffmpeg`, `ffprobe`, `adapters[]`, `backends[]` (`verified|detected|unsupported`, per-codec encode/decode results, notes), `selection {requested, effective, device, fallbackReason}`, `software`, `cache`.
- `POST /config {maxConcurrentVideoTranscodes, maxTranscodeHeight, hardwareAcceleration, hardwareDevice, cacheMaxBytes, maxAheadSeconds}` — runtime changes; the web app also persists them to `engine.json`.
- The engine reads `NOTFLIX_DATA_DIR` → `config/engine.json` + `secrets/engine-secret`; env vars override (see CONFIGURATION.md). It refuses to start without a secret and with an unsafe cache folder.

The browser only ever sees `/api/playback/<sessionId>/…` URLs; the relay checks that the signed-in
account owns the session (or a short-lived signed capability link for Chromecast).

## Media engine (`services/media-engine`)

| Area | Files |
|---|---|
| Startup, routes, auth middleware | `Program.cs`, `Api/Views.cs` |
| Configuration | `EngineConfig.cs`, `EngineOptions.cs` |
| Probing | `Media/MediaProber.cs`, `Media/MediaProbe.cs`, `Media/Languages.cs` |
| Hardware | `Media/HardwareCapabilities.cs` (parallel detection with real test encodes/decodes), `Media/HardwareBackends.cs` (catalog, auto-selection), `Media/GpuAdapters.cs`, `Media/HostPlatform.cs`, `Media/FfmpegLocator.cs` |
| Decisions | `Playback/PlaybackDecider.cs` (pure, unit-tested), `Playback/Models.cs` |
| FFmpeg | `Playback/FfmpegArgsBuilder.cs` (argument lists per backend), `Playback/TranscodeJob.cs` (process, progress, throttling, error classification), `Processes/*` (`IProcessRunner`, Job Objects on Windows) |
| Sessions | `Playback/SessionManager.cs`, `Playback/PlaybackSession.cs`, `Api/DirectStreamer.cs`, `Playback/CacheJanitor.cs` |
| Security | `Security/PlaybackTicket.cs`, `Security/SourceGuard.cs` |

## Audit of the original installation (what was found)

The private installation this edition was derived from was a single-user deployment:

- **Configuration** came from a repository `.env` (also walked up to and read by the engine) merged
  with `.data/settings.json`; credentials lived in both. The session-signing key fell back to the
  Plex token and then to a hard-coded development string; the engine and web defaulted to fixed
  ports 4119/4120; development origins listed a personal LAN address and domain.
- **Accounts**: open sign-up where the first sign-up became owner (racy under concurrency), with a
  claim-code flow for pre-role accounts; scrypt with default cost (N=2¹⁴) run synchronously.
- **Plex** was woven through ~40 files: library sync and database, Plex sign-in, Plex HLS/stream
  proxies, library-generated hero videos, Plex-first playback ordering, download bridging.
- **Hardware**: the engine detected only NVIDIA (`nvidia-smi`, `*_nvenc`, `*_cuvid`) and its decision
  ladder was NVDEC+NVENC → CPU+NVENC → x264; the web app also had legacy in-process FFmpeg routes
  hard-coding NVENC.
- **TVDB** was only used to fill episode gaps for Plex library shows.
- **Release search** used Torrentio by default (token embedded) and optionally Peerflix.

All of the above was generalized or removed as described in this repository's docs; the engine's
proven playback behaviour (decisions, HLS generations, seeking, throttling, subtitles, source
switching, diagnostics) was kept and extended.

## Android TV client

The TV app lives in its own repository, [notflix-debrid-google-tv](https://github.com/jdepew88/notflix-debrid-google-tv); the phone/tablet app in
[notflix-debrid-android](https://github.com/jdepew88/notflix-debrid-android). Both use the same API.
It uses the same HTTP API as the website, finds servers through `_notflix._tcp` ([LAN-DISCOVERY.md](LAN-DISCOVERY.md)),
verifies them with `GET /api/health`, and signs in with the server's own accounts. It never talks to
Real-Debrid, TMDB or the media engine directly. That health response and the announcement are the
contract between the two repositories; `api` in both is bumped on breaking changes.

## Tests

| Suite | Command | Covers |
|---|---|---|
| Engine unit (126) | `npm run engine:test` | decisions incl. every backend, FFmpeg arguments, tickets, SSRF guard, fMP4/playlist parsing, config loading, cache janitor safety, hardware detection for NVIDIA/Intel/AMD/VA-API/VideoToolbox/no GPU/no FFmpeg (**simulated**, labelled `Category=Simulated`) |
| Web unit (63) | `npm test` | install paths/config/secrets/setup code/locks, cache-folder safety, full setup flow through the real route handlers (simulated TMDB/RD responses), concurrent owner creation, sign-up policy, roles, scrypt + legacy hash upgrade, sessions, signed URLs, settings validation, source ranking, languages, genres |
| Fresh install E2E (40 + 6) | `scripts\notflix.ps1 test -Integration` or `node scripts/test-install-e2e.mjs` | a real server on throwaway data: setup code, owner race, real TMDB/RD rejection of bad credentials, real hardware report, owner-only config, sign-up closed, Direct Play / remux / audio-only / video transcode with every verified backend and software through the authenticated relay (ffprobe-checked), session termination, cross-account and anonymous refusal; restart persistence |
| Engine matrix (35) | part of `-Integration`, or `npm run test:engine` | real FFmpeg: codec matrix, 10-bit, HDR tone mapping, seeks, throttling, cancellation, network drop, expired links, AMF forced run |
| Browser (Playwright) | `scripts\notflix.ps1 test -Browser` | UI flows in real Chrome on a pre-configured throwaway instance; catalog/detail tests need a real TMDB key (`NOTFLIX_TEST_TMDB_KEY`), live Real-Debrid tests need `NOTFLIX_TEST_RD_TOKEN` + `E2E_LIVE_DEBRID=1` |
| Windows launcher processes & persistence | `node scripts/test-windows-launcher.mjs` | two installations built in throwaway folders, driven only through the `.cmd` launchers: onboarding once, stop/start/restart without `-DataDir` (remembered folder), status, lost PID records, stale PID records naming unrelated processes, servers from older launchers, two data folders from one app folder and two installations at once, unavailable/damaged data folder (recovery error, nothing created), explicit new data folder, LAN discovery (announced on the actual web port while running, withdrawn on stop, re-announced on restart and after a port change; never the engine port or an unfinished setup); the OS default data folder is never opened |
| Notifications (unit, 62) | `npm test` (`src/lib/notifications/*.test.ts`) | episode/season detection and time rules, release classification per region, ranking, preferences and quiet hours, per-profile isolation, dedupe across runs, limits, maturity, scheduler lease/backoff/restart, TMDB retries, Web Push encryption + VAPID verified against a simulated push service, subscription lifecycle and SSRF checks, the API route handlers (auth, CSRF, ownership), browser permission states and revocation with simulated browsers, the service worker's push/click handling, existing-installation migration — all with mocked TMDB and fixed dates |
| Notifications (browser) | part of `scripts
otflix.ps1 test -Browser` (`e2e/notifications.spec.ts`) | real Chrome: bell badge/popover, keyboard, read/unread/dismiss/mark all, persistence, empty/error states, history paging, profile isolation, title links and deep links, per-profile settings, permission granted → service worker → push message shown (DevTools), foreground fallback, permission revoked, refused permission never re-requested |
| Windows install & onboarding | `node scripts/test-windows-install.mjs` | a fresh copy in a path with spaces/parentheses: `Setup-Notflix.cmd` twice (no reinstall), simulated missing tools / missing WinGet, `Start-Notflix.cmd` port conflicts, browser address, no duplicates, launcher lock, restart, interrupted setup resumed in real Chrome, official credential links, invalid credentials, owner-only reconfiguration, key replacement, hardware changes, owner credential warning, leak checks, `Stop-Notflix.cmd` with an active conversion, unrelated processes untouched |
| Live Real-Debrid | `node scripts/test-live-debrid.mjs <url> <account> <password>` | your configured server: search, link resolution, engine session, bytes flowing (public-domain film by default) |

## Source quality (per-profile playback-quality presets)

Each profile stores a playback-quality preset as `sourceQuality` in its preferences. The preset is a
resolution ceiling plus a size limit per video file, in decimal bytes with a strict "under". Shared
logic lives in `src/lib/source-quality.ts`. There are four presets:

| Preset | Ceiling | File size |
| --- | --- | --- |
| `720p` | 720p | under 1,900,000,000 bytes |
| `1080p` | 1080p | under 4,900,000,000 bytes |
| `4k` | 4K | under 7,000,000,000 bytes |
| `4k-unlimited` | 4K | no limit, so no size check |

- **New profiles** save `720p`. The creator can open the optional "Playback quality" control and pick
  any of the four instead.
- **Changes afterwards** are for administrators only: the `setSourceQuality` action in
  `POST /api/user/profiles`. Ordinary preference saves (`PUT /api/user/state`) never change the
  preset, whatever they send.
- **Profiles with no saved value** (everything created before presets existed) behave as `current`:
  no extra limits, as before.
- **Preview-era values** (`720p-2gb`, `1080p-3gb`, `4k-10gb`, `4k-20gb`, `4k-max-70gb`) keep their
  behavior. They are never remapped, and only an administrator replaces them with one of the four.
- **API:** profiles sent to clients carry `sourceQuality` and `sourceQualityLabel`. Source listings
  and playback results carry `sourceQuality.summary`, the one line shown to viewers ("Auto picks up
  to 720p.").
- **Play anyway** (an explicit `streamIndex` outside the limit) applies to that selection only. It
  changes no preset, and the web app does not remember it as the title's preferred release.

Sign-in through authentik, administrators from authentik groups, and device sign-in for the TV and
phone apps are described in [AUTHENTIK.md](AUTHENTIK.md).

- Facts per release, most reliable first: engine measurement (`/probe` or the session about to play),
  `behaviorHints.videoSize`, then the listing. Listing sizes are binary units labelled "GB"
  (measured: Torrentio "2.33 GB" = 2,501,234,897 bytes). A season-pack listing's size counts as the
  episode's only when the listing names the file it plays; otherwise it is "unknown".
- `POST /api/playback/start` (automatic selection, Try again, quality menu, next episode): only
  releases within the limits are tried, including fallbacks. Unknowns that could be picked are
  verified (max 3 probes); a session whose measured file turns out to be over the limits is closed
  before the client sees it and the next release is tried. With nothing eligible it fails with
  `code: "outside-profile-limits"`. An explicit `streamIndex` is the viewer's deliberate choice.
- `GET /api/playback/sources` lists only releases within the limits by default (older clients,
  including the TV app, honour the setting unchanged); `scope=all` returns every release with
  `limit: {status: within|outside|unknown, reasons}` and `facts`. `index` always refers to the full
  ranked list. `caps=<client capabilities JSON>` adds the engine's exact playback-mode `prediction`.
- Engine `POST /probe` accepts optional `client` + `preferences` and then returns `prediction`
  (`mode`: DirectPlay | Remux | AudioTranscode | VideoTranscode) from the same pure decider sessions use.
