# Fresh installation runbook (Windows 11)

A complete Notflix installation on a new Windows computer from the public release artifacts, ending
with the Android apps connecting at home and from outside. Nothing here depends on an earlier
installation, personal configuration files or any developer-run service. Each step says how to check
it worked.

Placeholders used below: the Notflix computer's LAN address `192.168.1.100`, the remote name
`notflix.example.com`, HTTPS port `4469`. Use your own values.

## 0. What you need

- Windows 11 (or Windows 10 1809+), 64-bit, an administrator account for the installer prompts.
- A TMDB API key (free) and a Real-Debrid premium account (see [ONBOARDING.md](ONBOARDING.md)).
- For remote access: a domain whose DNS you can edit (Cloudflare recommended for automatic
  certificates), access to your router (pfSense in the examples), and a public IPv4 address on it (not
  carrier-grade NAT).
- The release artifacts: the server ([notflix-debrid-server](https://github.com/jdepew88/notflix-debrid-server),
  ZIP or `git clone`), the phone/tablet APK from
  [notflix-debrid-android releases](https://github.com/jdepew88/notflix-debrid-android/releases) and the TV APK from
  [notflix-debrid-google-tv releases](https://github.com/jdepew88/notflix-debrid-google-tv/releases), each with
  its `.sha256` file.

Verify the APKs before installing them:

```powershell
Get-FileHash .\notflix-debrid-android-v*.apk, .\notflix-debrid-google-tv-v*.apk -Algorithm SHA256
```

The hashes must match the `.sha256` files published next to the APKs.

## 1. Server dependencies and installation

1. Extract the server to a folder you own, for example `C:\Notflix` (or `git clone` it).
2. Double-click **`Setup-Notflix.cmd`**. It offers to install Node.js 22 LTS, the .NET 10 SDK and FFmpeg
   with WinGet (`requirements.winget`), installs packages and builds the web app and media engine.
   *Check:* the window ends with "Build complete. Next: double-click Start-Notflix.cmd".
3. Optional: `scripts\notflix.ps1 shortcut` for a Desktop shortcut.

Details and troubleshooting: [INSTALL-WINDOWS.md](INSTALL-WINDOWS.md).

## 2. Data folder and first start

- Data (accounts, settings, credentials, logs, certificates) lives in `C:\ProgramData\NotflixDebrid`
  by default, or another folder with `Start-Notflix.cmd -DataDir D:\NotflixData`. It is restricted to
  the account running Notflix. Back it up privately. ([CONFIGURATION.md](CONFIGURATION.md))
- Double-click **`Start-Notflix.cmd`**. It starts the media engine (127.0.0.1:8421) and the web app
  (127.0.0.1:8420), opens the browser at first-run setup and shows the **setup code**.
  *Check:* `scripts\notflix.ps1 status` shows both running.

## 3. Owner account and setup

In the browser on the server computer: enter the setup code, create the **owner** account (strong,
unique password), then TMDB, Real-Debrid, release sources and hardware. ([ONBOARDING.md](ONBOARDING.md))
*Check:* Settings → System shows everything green; Settings → Playback self-test plays a sample.

## 4. Home network access (optional, for LAN apps and discovery)

Settings → Server & storage → **Allow other devices on my local network** and **Let TVs find this
server automatically**. Windows asks to allow Node.js on private networks: allow it.
*Check:* from a phone on the Wi-Fi, `http://192.168.1.100:8420` opens Notflix.

You can skip this and use only remote access (step 5) from every device.

## 5. Remote access (HTTPS)

Follow [REMOTE-ACCESS.md](REMOTE-ACCESS.md); in short:

1. **DNS**: A record `notflix.example.com` → your public IP, *DNS only* at Cloudflare; dynamic DNS if
   the IP changes.
2. **Settings → Remote Access**: *Install Caddy with Cloudflare DNS*; host `notflix.example.com`, port
   `4469`, certificate *Automatic: Let's Encrypt through Cloudflare DNS*; paste a Cloudflare token
   (Zone → Zone → Read, Zone → DNS → Edit, your zone only); *Enable remote HTTPS listener*; save.
   *Check:* status *Listening*, certificate *Trusted*, issued by Let's Encrypt, about 90 days left.
   (Try *Let's Encrypt staging* first if you expect to experiment.)
3. **Windows Firewall** (PowerShell as administrator):
   ```powershell
   New-NetFirewallRule -DisplayName "Notflix HTTPS (Caddy)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 4469 `
     -Program "C:\ProgramData\NotflixDebrid\proxy\bin\caddy.exe" -Profile Any
   ```
4. **pfSense**: static DHCP mapping for the server; *Firewall → NAT → Port Forward*: WAN, TCP, WAN
   address port 4469 → `192.168.1.100` port 4469, associated filter rule. Optional DNS Resolver host
   override `notflix.example.com` → `192.168.1.100`. AT&T gateways: IP Passthrough to the pfSense WAN.
5. **Test from outside** (phone on mobile data): `https://notflix.example.com:4469/api/health` shows
   `{"ok":true,"service":"notflix",…}` with a valid padlock. Ports 8420 and 8421 must not answer from
   outside (`Test-NetConnection notflix.example.com -Port 8421` → False).

## 6. Android apps

Install from the computer with `adb` (USB debugging / network debugging enabled on the device):

```powershell
adb install notflix-debrid-android-v0.3.0.apk     # phones and tablets (com.notflix.tablet)
adb install notflix-debrid-google-tv-v0.7.0.apk   # Google TV / Android TV (com.notflix.tv)
```

or copy the APK to the device and open it (allow installing from that source).

On first launch both show **Connect to Notflix**:

- **Find Server** lists Notflix servers announced on this network (needs step 4). Choose yours.
- **Enter Server Address**: at home `192.168.1.100` (the app adds `http://` and port 8420); away
  `notflix.example.com:4469` (the app uses HTTPS for anything that isn't a home-network address).

Then sign in with a Notflix account and pick a profile. The server is remembered; Settings in the app
shows it, can test it, switch to another one or **Forget this server**.

*Checks:* browse, play a title, seek, subtitles; close and reopen the app (it reconnects by itself);
on mobile data the remote address works; a wrong certificate (for example the *Test certificate*
mode) is refused with a certificate message, never "downgraded".

## 7. Troubleshooting

| Symptom | Look at |
|---|---|
| Setup won't build | `Setup-Notflix.cmd` output; [INSTALL-WINDOWS.md](INSTALL-WINDOWS.md#troubleshooting) |
| Apps don't find the server | LAN access + discovery on, firewall prompt allowed, same network, no client isolation; enter the address instead |
| "Can't reach your Notflix server" at home | server running (`scripts\notflix.ps1 status`), address and port, Windows Firewall |
| Remote: "certificate isn't trusted" | Settings → Remote Access certificate rows; staging or test certificate; name mismatch |
| Remote: timeout from outside | port forward, firewall rule, AT&T passthrough, DNS record IP, CGNAT |
| Certificate not issued | token permissions/zone, *Last certificate error*, `<data>\logs\proxy.log` |
| Playback | Settings → Playback self-test; [HARDWARE-ACCELERATION.md](HARDWARE-ACCELERATION.md) |

## 8. Acceptance checklist (to record when the clean installation is performed)

| Check | Result |
|---|---|
| Fresh Windows, no previous Notflix data or configuration | |
| Setup and first start from the public artifacts | |
| Owner, TMDB, Real-Debrid, self-test playback | |
| LAN access and discovery from both apps | |
| Remote access: trusted certificate, listener, outside test on mobile data | |
| 8420 / 8421 unreachable from outside | |
| Phone/tablet app: discover, manual LAN, manual remote, sign in, profile, play, seek, subtitles, relaunch, forget | |
| TV app: the same with the remote only | |
| Invalid certificate refused by both apps | |
| Stop-Notflix.cmd stops web, engine and proxy; nothing else | |

This checklist is part of the release; it is only "passed" once someone has actually run it on a clean
machine.
