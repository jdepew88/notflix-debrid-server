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

You need Docker (Docker Desktop on Windows and macOS) and Git. Open a terminal and run the four
commands below. The first startup builds the Notflix Docker image, which can take several minutes
(often 5–15).

```powershell
git clone https://github.com/jdepew88/notflix-debrid-server.git
cd notflix-debrid-server
docker compose up -d
docker compose logs notflix
```

The last command shows the Notflix logs, which include the **one-time setup code**. If it isn't
there yet, wait a few seconds and run `docker compose logs notflix` again.

Open **http://localhost:8420**, type the setup code, create your owner account and enter your TMDB
key and Real-Debrid token. Your settings, accounts and profiles live in the `notflix-data` volume, so
`docker compose down`, updates and rebuilds keep them. Apps connect with this computer's LAN address,
for example `192.168.0.20:8420`.

## Quick Start — Windows (No Docker Required)

Notflix also runs directly on Windows 10 (1809+) or 11, 64-bit. Setup checks for the software
Notflix needs (Node.js, the .NET 10 SDK and FFmpeg) and offers to install anything missing with
WinGet. It asks before it installs anything. You don't edit any `.env` files, and you don't need
administrator rights to run Notflix. Windows may show a permission prompt while Node.js or .NET
installs.

### Option A — Download ZIP (Easiest)

Docker and Git are **not** required for this method.

1. Visit <https://github.com/jdepew88/notflix-debrid-server>.
2. Select **Code → Download ZIP**.
3. Extract the ZIP into a folder: right-click it and choose **Extract All**. Any folder works, and
   spaces in the name are fine.
4. Open the extracted folder.
5. Double-click `Setup-Notflix.cmd`.
6. If setup lists missing software, answer **Y** to install it.
7. When setup asks *Create a "Start Notflix" shortcut on your Desktop?*, answer **Y** (Yes).
8. Double-click **Start Notflix** on your Desktop to launch Notflix. Your browser opens.
9. Complete the first-run setup wizard in the browser:
   - Create your username and password.
   - Paste your TMDB API key (<https://www.themoviedb.org/settings/api>) and your Real-Debrid API
     token (<https://real-debrid.com/apitoken>). The wizard has a button for each page.
   - The wizard tests your graphics card automatically.
   - Press **Finish setup** and start browsing.

### Option B — Install Using Command Prompt or PowerShell

This method requires [Git for Windows](https://git-scm.com/download/win). Open Command Prompt or
PowerShell in the folder where you want Notflix, then run these commands:

```bat
git clone https://github.com/jdepew88/notflix-debrid-server.git
cd notflix-debrid-server
.\Setup-Notflix.cmd
.\Start-Notflix.cmd
```

Run them **one line at a time**, and let each command finish before you start the next. Setup
asks questions in the window, and any lines you paste ahead would be read as answers. Setup works
the same way as in Option A, including the offer to create the **Start Notflix** Desktop shortcut,
and it waits for a key press when it finishes. The `.\` in front of the file names is required in
PowerShell and also works in Command Prompt.

Both methods install the same application. The only difference is that a Git clone is easier to
update.

### The Start Notflix Desktop shortcut

If you answer **Yes** during setup, a **Start Notflix** shortcut is created on your Desktop.
Double-clicking it starts Notflix and opens it in your default web browser. If Notflix is already
running, it just opens the website. It never rebuilds Notflix or starts a second copy. The launcher
window closes by itself, and Notflix keeps running in the background.

If you answered No, you can double-click `Start-Notflix.cmd` in the Notflix folder instead. It does
exactly the same thing.

### Starting, stopping and checking Notflix

These files are in the Notflix folder: the folder you extracted from the ZIP, or the
`notflix-debrid-server` folder you cloned. Double-click them, or run them from a command prompt in
that folder.

| File | What it does |
|---|---|
| `Setup-Notflix.cmd` | Initial installation. Also rebuilds Notflix or repairs an incomplete setup. |
| `Start-Notflix.cmd` | Starts the server and opens the browser (the same as the **Start Notflix** shortcut). |
| `Stop-Notflix.cmd` | Stops the server and the media engine. |
| `Restart-Notflix.cmd` | Restarts the server. |
| `Status-Notflix.cmd` | Checks whether the server is running, and shows its address and data folder. Changes nothing. |

### If something goes wrong

If Notflix fails to start, the window stays open with the reason, which is also saved in
`%LOCALAPPDATA%\NotflixDebrid\launcher.log`. Run `Status-Notflix.cmd` to see whether it is running,
then try `Restart-Notflix.cmd`. If that doesn't help, run `Stop-Notflix.cmd` and then
`Setup-Notflix.cmd` again. Setup won't rebuild while Notflix is running. Running setup again
rebuilds the application without normally deleting your accounts, settings or watch history. Those
live in a separate data folder (`%ProgramData%\NotflixDebrid`). Rebuilding is not a factory reset.

To change what you entered in the first-run wizard (server address and network access, TMDB key,
Real-Debrid token, graphics card), sign in as the owner and use **Settings → Run the setup wizard again**
(under **System**).

For more troubleshooting, see [docs/INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md).

### What you need

| | |
|---|---|
| OS | Windows 10 (1809+) or 11, 64-bit |
| Software | Node.js 22+, .NET 10 SDK, FFmpeg + FFprobe. Setup installs them for you ([`requirements.winget`](requirements.winget)). |
| Graphics card | optional (NVIDIA, Intel or AMD are used when they pass a real test conversion; otherwise the processor) |
| Accounts | your own free TMDB account and your own premium Real-Debrid subscription |

On Linux and macOS, use Docker (above). Native launchers for them are on the
[roadmap](docs/ROADMAP.md); the engine already understands VA-API and VideoToolbox, but the
`.cmd` launchers are Windows-only today.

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
