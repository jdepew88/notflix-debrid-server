# Signing in through authentik

Notflix can trust the identity that an [authentik](https://goauthentik.io) forward-auth proxy (for example
Traefik with authentik's embedded outpost) has already verified. An approved viewer signs in to authentik
once and lands on the Notflix profile picker, without a Notflix password. TVs and phones sign in with a
short code that the person approves in a browser (device sign-in).

It is off by default. Notflix's own sign-in keeps working, for example for apps that reach the server
directly on the local network.

## How identity is checked

authentik's forward auth adds `X-authentik-*` headers to each request it lets through. One of them,
`X-authentik-jwt`, is a JWT that authentik signs for the proxy provider. Notflix accepts an identity only
when **all** of these hold (see `src/lib/proxy-identity.ts`):

1. `authentik.enabled` is true, and Notflix has a way to check signatures:
   - the provider's client secret is stored in Notflix's encrypted secrets (`authentik secret`).
     Signatures are HS256. authentik's proxy providers always sign this way: they have no signing key
     setting, and their JWKS address publishes no keys.
   - or, for a provider that signs with a certificate (RS256 or ES256), `authentik.jwksUrl` points at
     its JWKS address.
2. The TCP connection comes from one of `authentik.trustedProxies`. The default is loopback, which is
   how Docker Desktop's `host.docker.internal` reaches a server on the host. `server.mjs` records the
   address from the socket, and clients cannot set it.
3. The JWT signature is valid, it is not expired, and it matches the optional `issuer` and `audience`.
   `alg: none`, unknown keys and other algorithms are refused.
4. If `viewerGroups` is set, the user is in one of those groups.

Only claims inside the signed JWT are used. The unsigned `X-authentik-username` and `X-authentik-groups`
headers are ignored, so another machine on the LAN, or another container on the same host, cannot
become someone by sending headers. A missing or invalid identity never grants access: the request is
handled as if no proxy were involved, and needs a Notflix session.

**Who is let in** is decided in authentik, through the application's policy and group bindings. Users
who are not bound to the application are refused by the proxy before Notflix sees the request.
`viewerGroups` is an optional second check in Notflix.

**Accounts and roles.** Approved viewers use one Notflix account, the household's: the owner's account,
or `authentik.accountId`. They choose a profile inside it. Each person's Notflix role comes from
authentik:

- People listed in `ownerUsers` (username, email or authentik user id) act as the **owner** of the
  household account: server settings, credentials and everything an owner can do, without the Notflix
  password. Only people listed by name count; groups never make anyone the owner. Add yourself with
  `node scripts\notflix-cli.mjs authentik owner add <your authentik username or email>`.
- People in `adminGroups`, or listed in `adminUsers` (username or email), are Notflix administrators.
- Everyone else is a viewer. A viewer can browse, play, use Source and create profiles. A viewer cannot
  change a saved playback-quality preset, delete profiles, change PINs or maturity settings, or change
  server settings.

All of these checks run on the server, for every route.

**Signing out** in Notflix also sends the browser to authentik's outpost sign-out
(`/outpost.goauthentik.io/sign_out`).

## Setting it up

1. In authentik, open the Notflix **proxy provider** (forward auth, single application).
   - Leave **Certificate** as it is. It is the outpost's TLS certificate, not a JWT signing key.
   - Make sure the people who should use Notflix are bound to the application.
   - Pick the group whose members should be Notflix administrators.
2. On the Notflix server:

   ```powershell
   node scripts\notflix-cli.mjs authentik enable `
     --public-url https://notflix.example.com `
     --admin-group "Notflix admins"
   ```

   Then store the provider's client secret. It is read from stdin, stored encrypted and never shown
   again. authentik shows a proxy provider's client secret neither in the admin interface nor in its
   admin API, so an administrator of the authentik server reads it with authentik's shell and pipes it
   straight in. Nothing appears on screen or in the command history. Use your own container name and
   application slug:

   ```powershell
   (docker exec authentik-server ak shell -c "print(ProxyProvider.objects.get(application__slug='notflix').client_secret)" 2>$null | Select-Object -Last 1) | node scripts\notflix-cli.mjs authentik secret
   node scripts\notflix-cli.mjs authentik status
   ```

   `ak shell` prints a few banner lines first; `Select-Object -Last 1` keeps only the secret. If the
   provider's client secret is ever changed, run the same line again.

   The settings are read for each request, so no restart is needed.
   `node scripts\notflix-cli.mjs authentik check` shows whether a signature key is available (the
   number of keys the provider publishes, and whether a secret is stored). With neither, nobody is
   signed in through authentik and Notflix shows its own sign-in page.
   `node scripts\notflix-cli.mjs authentik disable` turns it off again.
3. If your proxy does not connect from loopback, add its address with `--trusted-proxy <cidr>`. Only
   list addresses that nothing except the proxy can connect from.

`--public-url` is the address people use through the proxy. Device sign-in links point there
(`<public-url>/link`).

## authentik as the only sign-in (optional)

Where everyone signs in through authentik, Notflix's own username/password sign-in can be turned off:

```powershell
node scripts\notflix-cli.mjs authentik owner add <your authentik username or email>
node scripts\notflix-cli.mjs accounts password-sign-in off
```

The command refuses while authentik cannot check signatures, so the server never ends up with no way
in. Then:

- The sign-in page never shows the password form. Through the proxy, an approved person goes straight
  to the profile picker. Opened by a LAN or VPN address (no authentik in front), the page only links
  to `--public-url`.
- `/api/auth/login`, `/api/auth/signup` and `/api/auth/password` are refused. Existing password
  sessions, and apps that were approved from a password session, stop working.
- `GET /api/health` lists only `"device"`, so apps offer only device sign-in, approved through
  authentik. Apps reach the server directly (LAN or VPN) with their own session after that.
- Profile PINs and Kids restrictions are unchanged.

`accounts password-sign-in on`, or `authentik disable`, turns the Notflix sign-in back on. The offline
recovery commands (`accounts reset-password`, `accounts claim-owner`) keep working on the server.

## Device sign-in (TV and phone apps)

Apps on the local network talk to the server directly, not through the proxy. They sign in like this
(OAuth device authorization, RFC 8628; see `src/lib/device-auth.ts`):

1. The app calls `POST /api/auth/device/start`. It receives a secret `deviceCode` that it keeps, and a
   short `userCode` that it shows, as `ABCD-EFGH` and as a QR code for `<public-url>/link?code=…`.
2. The person opens that address in a browser. authentik signs them in, and they approve the device by
   name on the `/link` page.
3. The app polls `POST /api/auth/device/token` with its `deviceCode`. Once the device is approved, the
   app receives the same session cookie a browser gets. It is bound to a grant that carries the
   approver's role, never more, and never the owner's: an app the owner links is an administrator.

The code is one-time and expires after 10 minutes. Code lookups and starts are rate limited. A linked
device stays signed in for 30 days after it was last used.

Administrators see linked devices under **Settings → Linked devices** and can remove them. A removed
device is signed out at once. An app that signs out gives up its grant.

`GET /api/health` lists `"device"` in `auth` when device sign-in is available, so apps know to offer it.
Older servers list only `"password"`.
