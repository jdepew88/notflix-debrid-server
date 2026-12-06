# Remote access (HTTPS, no VPN or tunnel needed)

Remote access lets the Notflix apps and browsers reach your server from anywhere at an address like
`https://notflix.example.com:4469`. It is off until the owner turns it on in **Settings → Remote
Access**. Notflix never changes your router, firewall or public DNS: the steps on those devices are
yours, and this page explains them.

Nothing here needs Tailscale, Cloudflare Tunnel, a VPN or a service run by the Notflix developers.
If you already use a VPN, you can still enter an address reachable through it in the apps.

## How it works

```
 phone / TV / browser                        your Notflix computer
 ─────────────────────  HTTPS :4469   ┌──────────────────────────────────────────────────────────┐
 https://notflix.example.com:4469 ───▶│ Caddy (managed by Notflix)                               │
        (your router forwards         │   TLS + certificates (Let's Encrypt or your own files)   │
         TCP 4469 to this computer)   │   adds a per-start proxy key and the client's address    │
                                      └───────────────┬──────────────────────────────────────────┘
                                         HTTP, 127.0.0.1:8420 (this computer only)
                                      ┌───────────────▼──────────────────────────────────────────┐
                                      │ Notflix web app + API (server.mjs)                       │
                                      └───────────────┬──────────────────────────────────────────┘
                                         X-Engine-Key, 127.0.0.1:8421 (this computer only)
                                      ┌───────────────▼──────────────────────────────────────────┐
                                      │ Media engine                                             │
                                      └──────────────────────────────────────────────────────────┘
```

- **One public port.** Only Caddy's HTTPS port (default 4469, configurable) faces the network. Video,
  subtitles, posters, sign-in and the API all use that same origin. There is no second streaming port.
- **The media engine is never exposed.** Caddy forwards only to the web app; the engine stays on
  `127.0.0.1`, behind the web app's authenticated relay (`/api/playback/<session>/…`).
- **No proxy administration.** Caddy runs with its admin API switched off and a generated
  configuration (`<data>\proxy\Caddyfile`). Changes made in Settings restart it.
- **Started and stopped with Notflix.** The web server runs Caddy as its own child process while
  remote access is on and configured, restarts it if it crashes, and stops it when Notflix stops.
  `Stop-Notflix.cmd` also ends a proxy of this data folder that outlived its web server; it never
  touches any other program.
- **Streaming is not buffered.** Responses are passed through as they arrive (range requests, HLS
  segments, long requests and WebSockets work as on the home network).

LAN access can stay **off** when you use remote access: the web app then listens on `127.0.0.1`
only and Caddy is the only way in from other devices. Turn LAN access on as well if devices at home
should use plain `http://<pc>:8420` and automatic discovery.

## Quick start

1. **Install Caddy.** Settings → Remote Access → *Install Caddy with Cloudflare DNS* (for automatic
   certificates through Cloudflare) or *Install standard Caddy* (for your own certificate files).
   Or from a terminal in the Notflix folder: `scripts\notflix.ps1 proxy-install [-Cloudflare]`.
2. **Pick a name.** Create a DNS record such as `notflix.example.com` pointing to your public IP
   (see [DNS](#dns)).
3. **Choose how the certificate is obtained** (see [Certificates](#certificates)) and enter what it
   needs (a Cloudflare API token, or the certificate file paths).
4. **Enable the remote HTTPS listener**, keep port 4469 (or choose another) and save.
5. **Forward the port** on your router to this computer (see [Router](#router-pfsense-example)),
   allow it in Windows Firewall (see [Windows Firewall](#windows-firewall)).
6. **Test from outside** your network (see [Testing](#testing-from-outside-your-network)).
7. In the apps: *Enter Server Address* → `notflix.example.com:4469` (the apps use HTTPS for any
   address that isn't on your home network).

The page shows the web app, media engine, proxy and certificate status, and a copyable connection
address. *Check the listener* connects to the HTTPS port on this computer and reports the certificate
clients will see. That proves the listener works; it does **not** prove that your router forwards
the port: test that from outside.

## Certificates

Apps and browsers only connect when the certificate is valid for the address they use and issued by
an authority they trust. Notflix never disables these checks, and the apps never fall back to plain
HTTP when a certificate fails.

### Automatic: Let's Encrypt through Cloudflare DNS (DNS-01) — recommended

Caddy proves you control the name by creating a temporary TXT record through the Cloudflare API, gets
the certificate from Let's Encrypt and renews it automatically about a month before it expires. No
inbound port 80 or 443 is needed.

- Your domain's DNS must be hosted at Cloudflare (the free plan is enough). Cloudflare's proxy (orange
  cloud) and Cloudflare Tunnel are **not** used: set the record to **DNS only** (grey cloud).
- Create an API token (Cloudflare dashboard → My Profile → API Tokens → Create Token → *Edit zone
  DNS* template) with **Zone → Zone → Read** and **Zone → DNS → Edit**, limited to your zone. Paste it
  into Settings → Remote Access. Notflix checks it against your zone before saving, stores it
  encrypted in `<data>\secrets\secrets.json`, gives it to Caddy only through its environment, and
  never shows it again.
- Use *Let's Encrypt staging* while experimenting to avoid rate limits (staging certificates are
  deliberately untrusted), then switch it off.
- DNS-01 issues certificates for **names only**. It cannot issue a certificate for an IP address.

This needs the Caddy build with the `caddy-dns/cloudflare` module. The standard Caddy release
doesn't contain DNS plugins.

### Certificate files you manage (any DNS provider, any authority, IP certificates)

Point Notflix at a PEM certificate (with its chain) and private key. Use this when:

- your DNS is not at Cloudflare: obtain certificates with DNS-01 yourself, for example with
  [win-acme](https://www.win-acme.com/) or acme.sh and your DNS provider's plugin, and have it write
  the files to a fixed location;
- you have a certificate from another authority;
- you want to use a **public IP address** without a name: you need a certificate that lists that IP
  address (see below).

When the files change (a renewal), Notflix restarts Caddy within a minute to load them; videos that
are playing reconnect. Keep the key outside the Notflix program folder, readable only by the account
that runs Notflix.

### IP addresses

The apps accept a raw IP (`https://203.0.113.10:4469`), but a trusted connection to it needs a
certificate valid **for that IP**. Let's Encrypt does issue IP-address certificates, but only through
the HTTP-01 or TLS-ALPN-01 challenges, which need inbound **port 80 or 443** reaching the server,
and those certificates are short-lived (days). If you keep ports 80 and 443 closed, use a DNS name
instead (with dynamic DNS if your IP changes), or bring an IP certificate from an authority that
validates your IP another way. A self-signed or private-CA certificate for an IP is refused by the
apps.

### Test certificate (internal)

Caddy signs a certificate with its own local authority. No phone, TV or browser trusts it, and the
apps refuse to connect (as they should). Use it only to see that the listener starts.

### Where certificates are stored

`<data>\proxy\storage` (Caddy's storage: certificates, keys, ACME account). It is inside the data
folder, restricted to the account running Notflix, survives Notflix updates, and is never part of the
program folder or the repository.

## DNS

- **A record:** `notflix.example.com` → your public IPv4 address. **AAAA record:** only if this
  computer is reachable over IPv6 from the internet (your router must allow inbound TCP 4469 to it).
- **Dynamic DNS:** residential IP addresses change. Keep the record current with your router's
  dynamic DNS client (pfSense: *Services → Dynamic DNS*, which supports Cloudflare) or a small
  updater such as `ddclient`. Notflix does not detect or publish your public IP.
- **Cloudflare:** keep the record *DNS only*. Proxied records hide the port and terminate TLS at
  Cloudflare, which is a different setup.

## Router (pfSense example)

Example network: public IP on the pfSense WAN, the Notflix computer at `10.10.0.11` on the LAN.

```
 internet ── WAN TCP 4469 ──▶ pfSense ── NAT ──▶ 10.10.0.11 TCP 4469 (Caddy)
                                                   └─▶ 127.0.0.1:8420 (web app, same computer)
                                                         └─▶ 127.0.0.1:8421 (media engine, same computer)
```

Only 4469 is forwarded. Ports 8420 and 8421 are never forwarded: the hop from Caddy to the web app
happens inside the Notflix computer.

1. **Give the Notflix computer a fixed LAN address**: *Services → DHCP Server → LAN →* static
   mapping for its MAC address (or a static IP in Windows).
2. **Port forward**: *Firewall → NAT → Port Forward → Add*
   - Interface **WAN**, Address Family **IPv4**, Protocol **TCP**
   - Destination **WAN address**, Destination port range **4469** to **4469**
   - Redirect target IP **10.10.0.11** (single host), Redirect target port **4469**
   - Description `Notflix HTTPS`, Filter rule association **Add associated filter rule**
   - Save, **Apply Changes**. pfSense adds a matching rule under *Firewall → Rules → WAN*.
3. **NAT reflection / split DNS** (using the public name from inside your network):
   - preferred: *Services → DNS Resolver → Host Overrides*: `notflix.example.com` → `10.10.0.11`.
     Devices at home then connect straight to the Notflix computer on port 4469 with the same name,
     so the certificate still matches;
   - or enable NAT reflection for the rule (*System → Advanced → Firewall & NAT → Reflection for port
     forwards: NAT + proxy* or *Pure NAT*).
4. **IPv6** (optional): add a WAN firewall rule allowing TCP 4469 to the Notflix computer's global
   IPv6 address, and the AAAA record.

### AT&T gateways and IP Passthrough

AT&T fiber gateways (BGW210/BGW320 and similar) put their own NAT in front of pfSense. To give pfSense
the public IP:

- On the gateway: *Firewall → IP Passthrough*: Allocation Mode **Passthrough**, Passthrough Mode
  **DHCPS-fixed**, Passthrough Fixed MAC Address = the **pfSense WAN** MAC address. Save, then renew
  the pfSense WAN DHCP lease (or reboot pfSense). The pfSense WAN should now show the public IP.
- Without passthrough (double NAT), also forward TCP 4469 on the gateway (*Firewall → NAT/Gaming*) to
  the pfSense WAN address, then forward it again in pfSense as above.

Make these changes yourself; Notflix never logs into or reconfigures your gateway or pfSense.

## Windows Firewall

Allow inbound TCP 4469 to Caddy only (PowerShell as administrator; adjust the data folder if you
chose another one):

```powershell
New-NetFirewallRule -DisplayName "Notflix HTTPS (Caddy)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 4469 `
  -Program "C:\ProgramData\NotflixDebrid\proxy\bin\caddy.exe" -Profile Any
```

Do not open 8420 (unless you also want LAN access, and then only for the *Private* profile) and never
8421. Windows may also show its own "allow access" prompt the first time Caddy listens; allow it for
the networks you need.

## Testing from outside your network

A test from inside your home network does not show whether the port forward works (it may use NAT
reflection or the host override). Test from outside:

1. On a phone, turn **Wi-Fi off** (mobile data only) and open
   `https://notflix.example.com:4469/api/health` in its browser. Expected:
   `{"ok":true,"service":"notflix",…}` with a padlock (valid certificate).
2. From any computer elsewhere:
   ```
   curl -v https://notflix.example.com:4469/api/health
   openssl s_client -connect notflix.example.com:4469 -servername notflix.example.com </dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName
   ```
3. In the Notflix app on mobile data: *Enter Server Address* → `notflix.example.com:4469`.

**Check that only 4469 is reachable** (from outside):

```powershell
Test-NetConnection notflix.example.com -Port 4469   # TcpTestSucceeded : True
Test-NetConnection notflix.example.com -Port 8420   # False
Test-NetConnection notflix.example.com -Port 8421   # False
```

And on the Notflix computer:

```powershell
netstat -ano | findstr /R ":8420 :8421 :4469"
```

8421 must show `127.0.0.1:8421` only. With LAN access off, 8420 shows `127.0.0.1:8420`; 4469 shows
`0.0.0.0:4469` / `[::]:4469` (Caddy).

## What remote access changes on the server

Requests that come through the managed proxy are marked by the web server itself, never by a client
(`src/lib/install/request-trust.mjs`):

- they carry a random key that is new on every start and known only to the web server and the Caddy
  it started; anything else that claims to be the proxy (including a leftover Caddy from an earlier
  start) is refused, never treated as local;
- the client's address is the one Caddy saw on the connection; client-supplied `X-Forwarded-*`,
  `CF-*` and `X-authentik-*` headers are discarded, so rate limits and logs see real addresses and
  nobody can claim to be local or signed in through authentik;
- first-run setup (`/setup`, `/api/setup/*`) is never available remotely;
- changing server settings, credentials and accounts (`/api/config/*`, `/api/admin/*`, other than
  reading) is refused remotely unless the owner allows it (*Advanced → Allow changing server
  settings through remote access*);
- sign-in, setup and administration requests are rate-limited per remote client (on top of the
  per-account sign-in limits); playback is not;
- session cookies are marked `Secure`; HSTS is sent when the certificate is trusted.

Everything else is the same as at home: every API route still checks the session and the account's
role, media links are tied to the account that started playback, and credentials never leave the
server. See [SECURITY.md](SECURITY.md) for what remains your responsibility.

## Settings reference

`server.json` → `remoteAccess` (see [CONFIGURATION.md](CONFIGURATION.md)):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | run the HTTPS listener |
| `port` | `4469` | TCP port it listens on |
| `host` | `""` | DNS name or IP address clients use |
| `bindAddress` | `""` | listen on one local address only ("" = all) |
| `certMode` | `dns-cloudflare` | `dns-cloudflare`, `files` or `internal` |
| `acmeEmail` | `""` | optional contact address for Let's Encrypt |
| `acmeStaging` | `false` | Let's Encrypt staging (untrusted test certificates) |
| `certFile`, `keyFile` | `""` | PEM files for `certMode: files` |
| `caddyPath` | `""` | use your own `caddy.exe` ("" = the one in `<data>\proxy\bin`) |
| `allowRemoteAdmin` | `false` | allow changing settings through remote access |

The Cloudflare token is in `secrets.json` (`cloudflareApiToken`). Command line equivalents:
`node scripts/notflix-cli.mjs remote status | enable --host <name> [--port 4469] [--cert …] | disable | cloudflare-token`
and `proxy install [--cloudflare] | verify`.

### About the Caddy binary

- *Standard Caddy* is the official release from GitHub, accepted only if its SHA-512 matches the value
  pinned in `src/lib/install/remote-access.mjs` (copied from the release's signed checksums file).
- *Caddy with Cloudflare DNS* is built by Caddy's official build service (caddyserver.com). Those
  builds have no published checksum: Notflix accepts the download only if it runs, reports the pinned
  Caddy version and contains the Cloudflare module, then records its SHA-256 and refuses to start it
  if the file changes afterwards. If you prefer not to rely on the build service, build Caddy yourself
  (`xcaddy build v2.11.9 --with github.com/caddy-dns/cloudflare`) and set *Use my own caddy.exe*.
- The binary lives in `<data>\proxy\bin`, so Notflix updates keep it. `Setup-Notflix.cmd` installs it
  again if remote access is on and it is missing.

## Troubleshooting

| Status in Settings | Meaning and what to do |
|---|---|
| Needs configuration | Something required is missing (name, token, certificate files); the message says what. |
| Caddy not installed | Install it on the same page, or with `scripts\notflix.ps1 proxy-install`. A Cloudflare certificate needs the Cloudflare build. |
| Port in use | Another program listens on the HTTPS port; the message names it. Stop it or choose another port. |
| Waiting for certificate | Caddy is requesting the certificate. If an error is shown: check the token's permissions and zone, that the name is in that zone, and the staging setting. Let's Encrypt rate-limits repeated failures; use staging while testing. |
| Listening, certificate not trusted | Clients will refuse it: test certificate, staging, a certificate for another name, or an expired one. |
| Listening, trusted | The listener works on this computer. If the apps still can't connect from outside: port forward, Windows Firewall, AT&T passthrough, DNS record pointing at the wrong IP, or your ISP blocking inbound connections (CGNAT: your WAN IP is in `100.64.0.0/10` or differs from what websites report). |

Logs: `<data>\logs\proxy.log` (Caddy, JSON), `<data>\logs\proxy-console.log`, `<data>\logs\web.log`.
