# Run Notflix with Docker

This guide assumes you have never used Docker. At the end you will have one Notflix server running
on your computer. You, your family and the Notflix TV and phone/tablet apps connect to it over your
home network.

What Notflix needs from you:

- **A computer that stays on** while people watch: Windows 10/11, macOS or Linux, 8 GB of memory or
  more, and about 15 GB of free disk space (the program, plus a video cache of up to 10 GB).
- **A Real-Debrid account** (paid) and its API token: <https://real-debrid.com/apitoken>.
- **A free TMDB API key** for titles, posters and descriptions: create an account at
  <https://www.themoviedb.org>, then *Settings → API* → request a key (the "API Key", not the long
  "Read Access Token").

You type both into Notflix's setup page; they stay on your computer.

## 1. Install Docker

**Windows 10/11 and macOS:** install **Docker Desktop** from <https://www.docker.com/products/docker-desktop/>.

1. Run the installer and accept the defaults. On Windows, keep "Use WSL 2" selected. Restart if it
   asks you to.
2. Open Docker Desktop once and wait until it says *Engine running* (bottom left). You can skip
   signing in to a Docker account.
3. Optional: in Docker Desktop, *Settings → General → Start Docker Desktop when you sign in*, so
   Notflix comes back after a restart.

**Linux:** install Docker Engine and the Compose plugin for your distribution:
<https://docs.docker.com/engine/install/>. Then let your user run Docker:
`sudo usermod -aG docker $USER` and sign out and back in.

Check that it works. Open a terminal (Windows: *PowerShell*; macOS: *Terminal*) and run:

```
docker --version
docker compose version
```

Both should print a version number.

## 2. Get Notflix

Either download the project as a ZIP from its GitHub page (*Code → Download ZIP*) and unzip it, or
use Git:

```
git clone https://github.com/jdepew88/notflix-debrid-server.git
```

Then go into the folder (the one that contains `compose.yaml`):

```
cd notflix-debrid-server
```

## 3. Optional settings

Notflix works without any settings file. To change the port (default **8420**) or the time zone,
copy the example and edit it in a text editor:

```
# Windows PowerShell
Copy-Item .env.example .env
# macOS / Linux
cp .env.example .env
```

`.env` only holds the port and time zone. Never put passwords or tokens in it: Notflix asks for
those on its setup page and keeps them in its data volume.

## 4. Start Notflix

```
docker compose up -d
```

The first start builds Notflix on your computer. That takes 5–15 minutes and downloads about 2 GB.
Later starts take seconds. Check that it is running:

```
docker compose ps
```

`notflix` should show `Up` (and after a minute `healthy`).

## 5. Open the setup page

1. Find the setup code. It is printed when Notflix starts for the first time:

   ```
   docker compose logs notflix
   ```

   Look for `Setup code: XXXX-XXXX-XXXX`. (Or: `docker compose exec notflix cat /data/setup-code.txt`.)

2. In a browser on the same computer, open **http://localhost:8420** (or the port you chose).
3. Type the setup code. Then:
   - **Server**: leave *Port* at 8420 and *Allow other devices on the network* on. In Docker, the
     port people use is the one in `.env`; Notflix sets these two back at every start anyway.
   - **Owner account**: choose a username and a password. This is the administrator of your server.
   - **TMDB**: paste your API key and press *Test*.
   - **Real-Debrid**: paste your API token and press *Test*.
   - **Hardware**: shows what video conversion works in the container (usually the processor; see
     *Limits* below).
   - **Finish**.

You land on **Who's watching?** with a *Main* and a *Kids* profile. Add more with **Add profile**.
New profiles play up to 720p by default; open *Playback quality* to choose 1080p, 4K or 4K with no
size limit. Only the owner (or an administrator) can change it later.

To let other people sign in with their own account, open *Settings → Accounts* as the owner.

## 6. Connect from other devices

Other devices need this computer's address on your home network.

- **Windows:** `ipconfig` → the *IPv4 Address* of your Wi-Fi or Ethernet adapter, for example
  `192.168.0.20`. Ignore addresses from adapters named *vEthernet* or *WSL*.
- **macOS:** *System Settings → Wi-Fi → Details → IP address*, or `ipconfig getifaddr en0`.
- **Linux:** `hostname -I` (the first address).

**Browser on another device:** open `http://192.168.0.20:8420` (your address and port) and sign in.

**Android TV / Google TV app and phone/tablet app:**

1. Install the app.
2. On *Find your Notflix server*, choose **Enter Server Address Manually** (TV) or **Enter address**
   (phone/tablet) and type `192.168.0.20:8420`.
   *Search* only finds servers that announce themselves on the network, which Docker Desktop
   cannot do (see *LAN discovery* below), so typing the address is the normal way.
3. Sign in with a Notflix username and password, then pick a profile.

Both apps connect to the same server, so profiles, My List and watch history are shared.

**Firewall:** the first time another device connects, Windows may ask whether Docker Desktop may
communicate on networks. Allow it on **private** networks. If nothing asks and devices cannot
connect, see *Troubleshooting*.

## 7. Where your data is kept

Everything Notflix stores is in one Docker volume, `notflix-data` (mounted at `/data` in the
container):

| Folder in the volume | Contents |
|---|---|
| `config/` | Server settings and media engine settings |
| `db/` | Accounts, profiles, My List, watch history, preferences, linked devices |
| `secrets/` | TMDB key, Real-Debrid token and internal keys (readable only inside the container) |
| `cache/` | Temporary video cache (can be deleted; limited to 10 GB by default) |
| `logs/`, `run/` | Logs and status files |

Stopping, updating or rebuilding the container keeps the volume. Only `docker compose down -v` or
deleting the volume in Docker Desktop removes it.

**Back up** (with Notflix stopped):

```
docker compose stop
docker run --rm -v notflix-debrid_notflix-data:/data -v "${PWD}:/backup" alpine tar czf /backup/notflix-backup.tgz -C /data --exclude=./cache .
docker compose start
```

The volume name starts with the Compose project name, fixed as `notflix-debrid` in `compose.yaml` (so it
doesn't change with the folder name); `docker volume ls` shows it.

## 8. Everyday commands

Run them in the project folder:

| What | Command |
|---|---|
| Stop | `docker compose stop` |
| Start again | `docker compose start` |
| Restart | `docker compose restart` |
| See what it's doing | `docker compose logs -f notflix` (Ctrl+C to stop watching) |
| Status | `docker compose ps` |
| Remove the container, **keep** all data | `docker compose down` |

It starts by itself after a reboot as long as Docker is running (`restart: unless-stopped`).

**Update to a newer version:**

```
git pull                      # or download and unzip the new ZIP over the old folder
docker compose up -d --build
```

Accounts, profiles and settings stay, because they are in the volume.

**Server commands** (reset a forgotten password, list profiles, …):

```
docker compose exec notflix node scripts/notflix-cli.mjs accounts list
docker compose exec notflix node scripts/notflix-cli.mjs accounts reset-password <username>
docker compose exec notflix node scripts/notflix-cli.mjs profiles list
```

## 9. Optional: LAN discovery (Linux hosts only)

The apps can find a server automatically when it announces itself with mDNS (`_notflix._tcp`).
Announcements are multicast, which does not leave Docker's default network, and from inside it
Notflix only knows its container address. That is why `compose.yaml` turns announcing off and the
apps use the typed address.

On a **Linux** host you can share the host's network instead, and discovery works:

```
docker compose -f compose.yaml -f compose.host-network.yaml up -d
```

Notflix then listens on port 8420 of the host directly (the `.env` port does not apply), and the
apps list it under *Search*. Docker Desktop on Windows and macOS runs containers inside a virtual
machine, so it cannot do this: type the address there.

## 10. Optional: a reverse proxy (HTTPS, your own domain)

Skip this for home use. The basic setup above is complete without it.

To reach Notflix through a reverse proxy (Caddy, nginx, Traefik, a Cloudflare Tunnel):

1. Point the proxy at `http://<this computer>:8420`. Allow long responses and do not buffer
   them, because video streams through it. Pass the `Host` header through.
2. In Notflix, *Settings → Server*: turn on *Behind a reverse proxy* and set the public address.
3. Do not put a sign-in page in front of `/api/` that the apps can't pass. Notflix has its own
   accounts. A proxy that asks for an additional login blocks the TV and phone apps.

Example for Caddy (`Caddyfile`):

```
notflix.example.com {
    reverse_proxy 192.168.0.20:8420 {
        flush_interval -1
    }
}
```

Single sign-on through authentik (with Traefik forward auth) is supported but optional and more
involved; see [AUTHENTIK.md](AUTHENTIK.md).

## Troubleshooting

**The page does not open on this computer.**
`docker compose ps`: is it `Up`? If not, `docker compose logs notflix` shows why. A message about
port 8420 being in use means another program has it: set another port in `.env`, then
`docker compose up -d`.

**Other devices can't connect, but this computer can.**

- Use the computer's LAN address from step 6, not `localhost`, and include the port.
- The device must be on the same network (not a guest Wi-Fi network, which usually isolates devices).
- Windows: *Windows Security → Firewall & network protection → Allow an app through firewall*. Allow
  *Docker Desktop Backend* (`com.docker.backend`) on **Private** networks, and make sure your
  network is set to *Private* (*Settings → Network & internet → your connection → Private network*).
- From the other device's browser, open `http://<address>:8420/api/health`. You should see
  `"service":"notflix"`. If that works, the server is reachable and the app should connect with the same address.

**The app's Search finds nothing.**
Expected with Docker Desktop (see step 9). Use *Enter server address*. On Linux with
`compose.host-network.yaml`, check that the phone/TV and the server are on the same network segment
(many mesh or guest networks block multicast) and that UDP port 5353 isn't blocked by the host
firewall.

**"Setup code is not correct."**
Copy it again from `docker compose logs notflix`. It is only valid until the owner account exists.

**Forgot the owner password.**
`docker compose exec notflix node scripts/notflix-cli.mjs accounts reset-password <username>`
prints a temporary password.

**Videos play slowly or stutter.**
In Docker, video conversion uses the processor unless you pass a graphics card through to the
container (an advanced, Linux-only setup). Most TVs and browsers play the files directly or only
need the audio converted, which needs little processing. Choosing a lower *Playback quality* for a
profile helps on slow networks.

## Limits of the Docker setup

- No hardware video acceleration by default (processor only).
- No automatic discovery with Docker Desktop: apps use the typed address.
- Real-Debrid and TMDB accounts are required to finish setup and to watch anything.
