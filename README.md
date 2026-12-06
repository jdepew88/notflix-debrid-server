# Notflix Debrid Server

The server and web app of **[Notflix Debrid](https://github.com/jdepew88/notflix-debrid)**: this repository, plus the
[Android phone/tablet app](https://github.com/jdepew88/notflix-debrid-android) and the
[Google TV app](https://github.com/jdepew88/notflix-debrid-google-tv).

A self-hosted, Netflix-style streaming app for your own computer. It shows a catalog from
[TMDB](https://www.themoviedb.org/), finds releases that are cached on **your own Real-Debrid
account**, and plays them in the browser through a local media engine that only converts what a
device can't play directly — using whatever graphics hardware you have, or none at all.

> **Notflix provides no media.** It ships with no movies, shows, libraries or accounts. You need your
> own TMDB API key and your own Real-Debrid subscription, and you are responsible for having lawful
> access to anything you watch.

## What you get

- **Guided first-run setup** in the browser: server address and network access, the owner account,
  TMDB, Real-Debrid, and a hardware check that *tests* each acceleration option on your machine.
- **Browse** trending, popular and genre rows, search, title details with seasons and episodes,
  My List, Continue Watching and "Because you watched".
- **Profiles** per account (avatars, kids profiles with maturity limits, optional PINs), per-profile
  audio and subtitle language preferences, resume and watch history.
- **Smart playback**: Direct Play when the browser can decode the file, otherwise the cheapest
  conversion — repackaging without re-encoding, audio-only conversion, and only as a last resort a
  video conversion on NVIDIA (NVENC), Intel (Quick Sync), AMD (AMF), Linux VA-API, Apple
  VideoToolbox or the processor. Change release, audio and subtitles mid-play; seeking; stream
  diagnostics.
- **Private by default**: listens on `127.0.0.1` until you allow your local network; credentials stay
  on the server and are never sent to browsers, phones or TVs.

### Watch Notflix on Android phones, tablets and TVs

- Google TV / Android TV: **<https://github.com/jdepew88/notflix-debrid-google-tv>**
- Android phones and tablets: **<https://github.com/jdepew88/notflix-debrid-android>**

The apps connect to your Notflix Debrid server, discovers compatible servers automatically using
mDNS, and also supports manually entering the server address. It is only a client: this server must
be installed and running separately. At home, turn on **LAN access** and **Let TVs find this server
automatically** (Settings → Server & storage); away from home, use **Remote Access** (HTTPS, see
[docs/REMOTE-ACCESS.md](docs/REMOTE-ACCESS.md)). See each app's README for what has been tested.

## Quick start (Docker: Windows, macOS, Linux)

New to Docker? [docs/DOCKER.md](docs/DOCKER.md) walks through every step, from installing Docker
Desktop to connecting the TV and phone apps.

```
git clone https://github.com/jdepew88/notflix-debrid-server.git
cd notflix-debrid-server
docker compose up -d                 # first start builds the image (5–15 minutes)
docker compose logs notflix          # shows the one-time setup code
```

Open **http://localhost:8420**, type the setup code, create your owner account and enter your TMDB
key and Real-Debrid token. Your settings, accounts and profiles live in the `notflix-data` volume, so
`docker compose down`, updates and rebuilds keep them. Apps connect with this computer's LAN address,
for example `192.168.0.20:8420`.

## Quick start (Windows)

1. **Download** — on GitHub click **Code → Download ZIP**, then extract it (any folder; spaces are fine).
2. **Double-click `Setup-Notflix.cmd`** — it checks for Node.js, the .NET 10 SDK and FFmpeg, offers to
   install anything missing with WinGet (it asks first), builds Notflix, and offers to put a
   **Start Notflix** shortcut on your Desktop.
3. **Double-click Start Notflix** (or `Start-Notflix.cmd`) — Notflix starts, your browser opens the
   setup wizard, and the launcher window closes. Notflix keeps running in the background.
4. In the wizard, create your username and password, then paste your two keys. The wizard has a
   button for each official page:
   - TMDB API key: <https://www.themoviedb.org/settings/api>
   - Real-Debrid API token: <https://real-debrid.com/apitoken>
5. The wizard tests your graphics card automatically. Press **Finish setup** and start browsing.

From then on, double-click **Start Notflix** to start it, or to reopen the website if it is already
running; it never rebuilds or starts a second copy. `Stop-Notflix.cmd` stops it, and
`Restart-Notflix.cmd` and `Status-Notflix.cmd` do what they say. If a start fails, the window stays
open with the reason, which is also saved in `%LOCALAPPDATA%\NotflixDebrid\launcher.log`. No `.env`
files to edit, no administrator rights and no commands to type.

**With Git instead of the ZIP:** `git clone https://github.com/jdepew88/notflix-debrid-server.git`, then the
same double-clicks. Git is optional and only makes updating easier.

### What you need

| | |
|---|---|
| OS | Windows 10 (1809+) or 11, 64-bit |
| Software | Node.js 22+, .NET 10 SDK, FFmpeg + FFprobe. Setup installs them for you ([`requirements.winget`](requirements.winget)). |
| Graphics card | optional (NVIDIA, Intel or AMD are used when they pass a real test conversion; otherwise the processor) |
| Accounts | your own free TMDB account and your own premium Real-Debrid subscription |

Linux, macOS and Docker are on the [roadmap](docs/ROADMAP.md); the engine already understands
VA-API and VideoToolbox, but the launchers and packaging are Windows-only today.

Full instructions and troubleshooting: [docs/INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md) ·
the wizard step by step: [docs/ONBOARDING.md](docs/ONBOARDING.md).

## Documentation

| | |
|---|---|
| [DOCKER.md](docs/DOCKER.md) | Running Notflix with Docker Compose: install, first run, apps, volumes, updates, proxy, troubleshooting |
| [INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md) | Installing, starting, stopping, updating, troubleshooting |
| [ONBOARDING.md](docs/ONBOARDING.md) | Every setup step explained |
| [CONFIGURATION.md](docs/CONFIGURATION.md) | Data folder layout, settings files, ports, cache, environment overrides |
| [NOTIFICATIONS.md](docs/NOTIFICATIONS.md) | The bell: new episodes and seasons, releases, trending, recommendations; browser notifications, HTTPS, troubleshooting |
| [REMOTE-ACCESS.md](docs/REMOTE-ACCESS.md) | Using Notflix away from home over HTTPS (port 4469): certificates (Let's Encrypt DNS-01, your own files), DNS, pfSense port forwarding, Windows Firewall, testing, security |
| [FRESH-INSTALL.md](docs/FRESH-INSTALL.md) | Clean-install runbook for a new Windows computer, from public release artifacts to remote apps |
| [LAN-DISCOVERY.md](docs/LAN-DISCOVERY.md) | How TVs find the server automatically (mDNS/DNS-SD); firewall and router requirements |
| [HARDWARE-ACCELERATION.md](docs/HARDWARE-ACCELERATION.md) | GPU support, how it is tested, fallbacks |
| [SECURITY.md](docs/SECURITY.md) | Credentials, accounts, network exposure, threat model |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Web app, API, media engine and their contracts; tests |
| [RELEASING.md](docs/RELEASING.md) | Test suites, what needs live credentials, publishing a release |
| [AUTHENTIK.md](docs/AUTHENTIK.md) | Optional single sign-on through an authentik forward-auth proxy |
| [ROADMAP.md](docs/ROADMAP.md) | Linux, macOS, more debrid providers |

## Project layout

```
server.mjs                 web server entry (wraps Next.js; listening address, local-only gate)
src/app                    Next.js pages and API routes (setup wizard, browse, player, settings)
src/lib/install            data folder, configuration, credentials, first-start initialization
src/lib/debrid             debrid provider interface + Real-Debrid implementation
services/media-engine      .NET 10 media engine (probing, decisions, FFmpeg, HLS, hardware detection)
Setup-Notflix.cmd          install prerequisites (WinGet) and build: setup.ps1 + requirements.winget
Start-Notflix.cmd          start web server + engine, open the browser (wizard until setup is done)
Stop-Notflix.cmd           stop this installation's web server and engine
Restart-Notflix.cmd        stop + start;  Status-Notflix.cmd: processes, address, data folder
scripts/notflix.ps1        launcher behind the .cmd files (setup/start/stop/status/logs/test)
scripts/notflix-cli.mjs    offline maintenance (paths, port, move data, account recovery)
```

## License and trademarks

No license has been chosen yet, so no rights beyond GitHub's terms are granted for now.

Notflix is an independent project and is not affiliated with Netflix, TMDB or Real-Debrid. This
product uses the TMDB API but is not endorsed or certified by TMDB.
