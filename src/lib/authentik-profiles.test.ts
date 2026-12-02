/**
 * authentik sign-in, profile permissions and device sign-in through the real route handlers and the
 * request proxy (fresh data directory, no network). Identity arrives the way Traefik delivers it from
 * authentik's forward auth: an X-authentik-jwt signed with the provider's client secret, on a
 * connection from a trusted proxy address (x-notflix-peer, which server.mjs sets from the socket).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, generateKeyPairSync, sign as signData, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "notflix-authentik-"));
process.env.NOTFLIX_DATA_DIR = dataDir;

let currentCookies = new Map<string, string>();
let currentHeaders = new Headers();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (currentCookies.has(name) ? { name, value: currentCookies.get(name)! } : undefined) }),
  headers: async () => currentHeaders,
}));

const SECRET = "test-provider-client-secret-0123456789abcdef";

function b64(v: unknown) {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}
function jwt(claims: Record<string, unknown>, opts: { secret?: string; alg?: string } = {}) {
  const head = b64({ alg: opts.alg ?? "HS256", typ: "JWT" });
  const body = b64({ exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...claims });
  const sig = createHmac("sha256", opts.secret ?? SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${opts.alg === "none" ? "" : sig}`;
}
const VIEWER = { sub: "sub-sam", preferred_username: "sam", email: "sam@example.test", name: "Sam", groups: ["notflix-viewers"] };
const ADMIN = { sub: "sub-admin", preferred_username: "alex", email: "alex@example.test", name: "Alex", groups: ["notflix-viewers", "notflix-admins"] };

type Jar = Map<string, string>;
interface Req {
  method?: string;
  body?: unknown;
  jar?: Jar;
  identity?: Record<string, unknown> | string | null;
  peer?: string;
  extraHeaders?: Record<string, string>;
}
function request(url: string, init: Req = {}) {
  const jar = init.jar ?? new Map();
  currentCookies = jar;
  const headers = new Headers({ "content-type": "application/json", "x-notflix-peer": init.peer ?? "127.0.0.1", ...(init.extraHeaders ?? {}) });
  if (init.identity) headers.set("x-authentik-jwt", typeof init.identity === "string" ? init.identity : jwt(init.identity));
  if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
  currentHeaders = headers;
  return new NextRequest(new URL(url, "http://localhost:8420"), {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}
function keepCookies(res: Response, jar: Jar) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const [k, ...v] = pair.split("=");
    const value = v.join("=");
    if (/max-age=0/i.test(c) || value === "") jar.delete(k.trim());
    else jar.set(k.trim(), value);
  }
}

let routes: {
  me: typeof import("@/app/api/auth/me/route");
  login: typeof import("@/app/api/auth/login/route");
  logout: typeof import("@/app/api/auth/logout/route");
  health: typeof import("@/app/api/health/route");
  profiles: typeof import("@/app/api/user/profiles/route");
  state: typeof import("@/app/api/user/state/route");
  start: typeof import("@/app/api/auth/device/start/route");
  token: typeof import("@/app/api/auth/device/token/route");
  approve: typeof import("@/app/api/auth/device/approve/route");
  devices: typeof import("@/app/api/auth/devices/route");
};
let proxy: typeof import("@/proxy").proxy;
let runtime: typeof import("./install/runtime");
let users: typeof import("./users");
let ownerId = "";
const ownerJar: Jar = new Map();

async function call<T = Record<string, unknown>>(handler: (r: NextRequest) => Promise<Response>, url: string, init: Req = {}) {
  const res = await handler(request(url, init));
  if (init.jar) keepCookies(res, init.jar);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
const POST = (body: unknown, more: Req = {}): Req => ({ method: "POST", body, ...more });

function enableAuthentik(patch: Partial<import("./install/runtime").ServerConfig["authentik"]> = {}) {
  runtime.updateConfig((c) => {
    c.authentik = { ...c.authentik, enabled: true, publicUrl: "https://notflix.example.test", adminGroups: ["notflix-admins"], adminUsers: [], viewerGroups: [], ...patch };
  });
}

beforeAll(async () => {
  const { initializeInstall } = await import("./install/init.mjs");
  initializeInstall(dataDir);
  runtime = await import("./install/runtime");
  users = await import("./users");
  runtime.updateConfig((c) => {
    c.setup.completed = true;
    // Like the live server: other devices on the network may connect (TV app), so the proxy check matters.
    c.server.allowLan = true;
  });
  runtime.saveSecrets({ authentikJwtSecret: SECRET });
  enableAuthentik();
  const owner = await users.createOwner("alex", "owner-password-1");
  ownerId = owner.id;
  routes = {
    me: await import("@/app/api/auth/me/route"),
    login: await import("@/app/api/auth/login/route"),
    logout: await import("@/app/api/auth/logout/route"),
    health: await import("@/app/api/health/route"),
    profiles: await import("@/app/api/user/profiles/route"),
    state: await import("@/app/api/user/state/route"),
    start: await import("@/app/api/auth/device/start/route"),
    token: await import("@/app/api/auth/device/token/route"),
    approve: await import("@/app/api/auth/device/approve/route"),
    devices: await import("@/app/api/auth/devices/route"),
  };
  proxy = (await import("@/proxy")).proxy;
  const login = await call(routes.login.POST, "/api/auth/login", POST({ name: "alex", password: "owner-password-1" }, { jar: ownerJar }));
  expect(login.status).toBe(200);
});
afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(async () => {
  const { clearIdentityCache } = await import("./proxy-identity");
  clearIdentityCache();
});

const profileNamed = (name: string) => users.readUserState(ownerId).profiles.find((p) => p.name === name)!;

describe("authentik identity", () => {
  it("signs an approved viewer into the household account as a viewer, without a Notflix password", async () => {
    const me = await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { identity: VIEWER });
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ id: ownerId, role: "user", isAdmin: false, auth: "authentik", identityVerified: true, canManageProfiles: false, displayName: "Sam" });
  });

  it("makes only explicitly listed groups or users administrators", async () => {
    expect((await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { identity: ADMIN })).body.user).toMatchObject({ role: "admin", isAdmin: true });
    enableAuthentik({ adminGroups: [], adminUsers: ["SAM@example.test"] });
    expect((await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { identity: VIEWER })).body.user).toMatchObject({ role: "admin" });
    enableAuthentik();
  });

  it("never grants access without a valid identity from a trusted proxy", async () => {
    // Plain X-authentik-* headers (what a LAN client could send) are ignored.
    const forgedHeaders = await call(routes.me.GET, "/api/auth/me", { extraHeaders: { "x-authentik-username": "alex", "x-authentik-groups": "notflix-admins" } });
    expect(forgedHeaders.status).toBe(401);
    // A JWT signed with the wrong key, an unsigned one, an expired one.
    expect((await call(routes.me.GET, "/api/auth/me", { identity: jwt(ADMIN, { secret: "not-the-provider-secret-at-all!!" }) })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: jwt(ADMIN, { alg: "none" }) })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: jwt({ ...ADMIN, exp: Math.floor(Date.now() / 1000) - 3600 }) })).status).toBe(401);
    // A valid JWT, but sent straight to Notflix from another machine on the LAN.
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN, peer: "192.168.0.50" })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN, peer: "::ffff:192.168.0.50" })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN, peer: "::ffff:127.0.0.1" })).status).toBe(200);
  });

  it("refuses everything when authentik sign-in is off or the secret is missing", async () => {
    runtime.updateConfig((c) => {
      c.authentik.enabled = false;
    });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN })).status).toBe(401);
    enableAuthentik();
    runtime.saveSecrets({ authentikJwtSecret: "" });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN })).status).toBe(401);
    runtime.saveSecrets({ authentikJwtSecret: SECRET });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN })).status).toBe(200);
  });

  it("checks viewer groups, issuer and audience when configured", async () => {
    enableAuthentik({ viewerGroups: ["notflix-viewers"] });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: { ...VIEWER, groups: ["someone-else"] } })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: VIEWER })).status).toBe(200);
    enableAuthentik({ issuer: "https://auth.example.test/application/o/notflix/", audience: "client-1" });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: VIEWER })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: { ...VIEWER, iss: "https://auth.example.test/application/o/notflix/", aud: "client-1" } })).status).toBe(200);
    enableAuthentik({ issuer: "", audience: "" });
  });

  it("lets the request proxy through for a verified identity and lands on the profile picker", async () => {
    const page = await proxy(request("/", { identity: VIEWER }));
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toMatch(/\/profiles$/);
    expect((await proxy(request("/api/user/state", { identity: VIEWER }))).status).toBe(200);
    expect((await proxy(request("/api/user/state", { identity: VIEWER, peer: "10.0.0.9" }))).status).toBe(401);
    const forged = await proxy(request("/browse", { extraHeaders: { "x-authentik-username": "alex" } }));
    expect(forged.headers.get("location")).toMatch(/\/\?next=%2Fbrowse$/);
  });

  it("advertises device sign-in to apps only when it is set up", async () => {
    const res = await routes.health.GET();
    expect(await res.json()).toMatchObject({ auth: ["password", "device"], features: expect.arrayContaining(["profile-quality"]) });
    runtime.updateConfig((c) => {
      c.authentik.enabled = false;
    });
    expect(await (await routes.health.GET()).json()).toMatchObject({ auth: ["password"] });
    enableAuthentik();
  });
});

describe("profiles and playback quality", () => {
  it("lets a viewer create a profile in one step: default 720p, no password even with a Kids profile", async () => {
    const res = await call<{ profile: Record<string, unknown> }>(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "Sam" }, { identity: VIEWER }));
    expect(res.status).toBe(200);
    expect(res.body.profile).toMatchObject({ name: "Sam", sourceQuality: "720p", sourceQualityLabel: "720p" });
    expect(users.getProfilePreferences(ownerId, profileNamed("Sam").id).sourceQuality).toBe("720p");
  });

  it("accepts any of the four presets at creation, and nothing else", async () => {
    const big = await call<{ profile: Record<string, unknown> }>(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "Den TV", sourceQuality: "4k-unlimited" }, { identity: VIEWER }));
    expect(big.body.profile).toMatchObject({ sourceQuality: "4k-unlimited", sourceQualityLabel: "4K · No size limit" });
    const legacy = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "Old", sourceQuality: "4k-max-70gb" }, { identity: VIEWER }));
    expect(legacy.status).toBe(400);
    const junk = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "Junk", sourceQuality: "8k" }, { identity: VIEWER }));
    expect(junk.status).toBe(400);
  });

  it("keeps the existing password rule for password sessions", async () => {
    const res = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "NoPassword" }, { jar: ownerJar }));
    expect(res).toMatchObject({ status: 403, body: { code: "password_required" } });
    const ok = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "WithPassword", password: "owner-password-1", sourceQuality: "1080p" }, { jar: ownerJar }));
    expect(ok.status).toBe(200);
  });

  it("does not let viewers change a saved preset, delete profiles, or change locks", async () => {
    const sam = profileNamed("Sam");
    const set = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "setSourceQuality", profileId: sam.id, sourceQuality: "4k-unlimited" }, { identity: VIEWER }));
    expect(set).toMatchObject({ status: 403, body: { code: "admin_only" } });
    const del = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "delete", profileId: profileNamed("Den TV").id }, { identity: VIEWER }));
    expect(del).toMatchObject({ status: 403, body: { code: "admin_only" } });
    const pin = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "setPin", profileId: sam.id, pin: "1234" }, { identity: VIEWER }));
    expect(pin).toMatchObject({ status: 403, body: { code: "admin_only" } });
    const kids = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "restrictions", profileId: sam.id, isKids: false, maturity: "all" }, { identity: VIEWER }));
    expect(kids).toMatchObject({ status: 403, body: { code: "admin_only" } });
    expect(users.getProfilePreferences(ownerId, sam.id).sourceQuality).toBe("720p");
  });

  it("ignores a preset sent with ordinary preference saves (any role), but saves the rest", async () => {
    const jar: Jar = new Map();
    const sam = profileNamed("Sam");
    const select = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "select", profileId: sam.id }, { identity: VIEWER, jar }));
    expect(select.status).toBe(200);
    const put = await call<{ preferences: Record<string, unknown> }>(routes.state.PUT, "/api/user/state", {
      method: "PUT",
      body: { action: "setPreferences", preferences: { sourceQuality: "4k-unlimited", subtitleLanguage: "fr" } },
      identity: VIEWER,
      jar,
    });
    expect(put.status).toBe(200);
    expect(put.body.preferences).toMatchObject({ sourceQuality: "720p", subtitleLanguage: "fr" });
    expect(users.getProfilePreferences(ownerId, sam.id)).toMatchObject({ sourceQuality: "720p", subtitleLanguage: "fr" });
  });

  it("lets an authentik administrator assign a preset and delete a profile without a password", async () => {
    const sam = profileNamed("Sam");
    const set = await call<{ profile: Record<string, unknown> }>(routes.profiles.POST, "/api/user/profiles", POST({ action: "setSourceQuality", profileId: sam.id, sourceQuality: "1080p" }, { identity: ADMIN }));
    expect(set.status).toBe(200);
    expect(set.body.profile).toMatchObject({ sourceQuality: "1080p" });
    const legacy = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "setSourceQuality", profileId: sam.id, sourceQuality: "4k-20gb" }, { identity: ADMIN }));
    expect(legacy.status).toBe(400);
    const del = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "delete", profileId: profileNamed("Den TV").id }, { identity: ADMIN }));
    expect(del.status).toBe(200);
    expect(users.readUserState(ownerId).profiles.some((p) => p.name === "Den TV")).toBe(false);
  });

  it("keeps existing profiles: no saved value means no limits; legacy values stay until an admin changes them", async () => {
    const fresh = users.readUserState(ownerId);
    const main = fresh.profiles[0];
    const kids = fresh.profiles.find((p) => p.isKids)!;
    // A new account's starting profiles get the default playback quality.
    expect(fresh.preferencesByProfile?.[main.id]?.sourceQuality).toBe("720p");
    expect(fresh.preferencesByProfile?.[kids.id]?.sourceQuality).toBe("720p");
    // Profiles from before this setting existed have nothing stored.
    const legacy = structuredClone(fresh);
    for (const p of [main, kids]) delete (legacy.preferencesByProfile![p.id] as { sourceQuality?: unknown }).sourceQuality;
    users.writeUserState(ownerId, legacy);
    const state = users.readUserState(ownerId);
    expect(state.preferencesByProfile?.[main.id]?.sourceQuality).toBeUndefined();
    expect(users.publicUserState(state).profiles.find((p) => p.id === main.id)).toMatchObject({ sourceQuality: "current" });
    // A preview-era value.
    state.preferencesByProfile = { ...(state.preferencesByProfile ?? {}), [kids.id]: { ...users.getProfilePreferences(ownerId, kids.id), sourceQuality: "4k-20gb" } };
    users.writeUserState(ownerId, state);
    // Saving other preferences keeps both as they are.
    users.updateProfilePreferences(ownerId, main.id, { autoplayNextEpisode: false });
    users.updateProfilePreferences(ownerId, kids.id, { autoplayNextEpisode: false });
    const after = users.readUserState(ownerId);
    expect(after.preferencesByProfile?.[main.id]?.sourceQuality).toBeUndefined();
    expect(after.preferencesByProfile?.[kids.id]?.sourceQuality).toBe("4k-20gb");
    expect(users.getProfilePreferences(ownerId, kids.id).sourceQuality).toBe("4k-20gb");
  });

  it("still lets the owner (password session) assign presets", async () => {
    const res = await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "setSourceQuality", profileId: profileNamed("Sam").id, sourceQuality: "720p" }, { jar: ownerJar }));
    expect(res.status).toBe(200);
  });

  it("does not let a Kids profile create profiles or change presets", async () => {
    const jar: Jar = new Map();
    const kids = users.readUserState(ownerId).profiles.find((p) => p.isKids)!;
    await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "select", profileId: kids.id }, { identity: ADMIN, jar }));
    expect((await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "Sneaky" }, { identity: VIEWER, jar }))).body).toMatchObject({ code: "restricted_profile" });
    expect((await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "setSourceQuality", profileId: kids.id, sourceQuality: "4k" }, { identity: ADMIN, jar }))).body).toMatchObject({ code: "admin_only" });
  });
});

describe("device sign-in", () => {
  async function startCode(name = "Living room TV") {
    const res = await call<{ deviceCode: string; userCode: string; verificationUriComplete: string; interval: number }>(
      routes.start.POST,
      "/api/auth/device/start",
      POST({ deviceName: name, platform: "android-tv" }, { peer: "192.168.0.40" })
    );
    expect(res.status).toBe(200);
    return res.body;
  }

  it("signs a TV in after an authentik viewer approves its code; the TV gets the viewer's role", async () => {
    const tv: Jar = new Map();
    const code = await startCode();
    expect(code.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(code.verificationUriComplete).toBe(`https://notflix.example.test/link?code=${code.userCode}`);

    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: tv, peer: "192.168.0.40" }))).body).toMatchObject({ code: "authorization_pending" });
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: tv, peer: "192.168.0.40" }))).body).toMatchObject({ code: "slow_down" });

    // Approving needs a signed-in person; the code alone does nothing.
    expect((await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: code.userCode, approve: true }))).status).toBe(401);
    const lookup = await call<{ request: Record<string, unknown> }>(routes.approve.GET, `/api/auth/device/approve?code=${code.userCode}`, { identity: VIEWER });
    expect(lookup.body.request).toMatchObject({ deviceName: "Living room TV" });
    expect((await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: code.userCode, approve: true }, { identity: VIEWER }))).status).toBe(200);

    const done = await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: tv, peer: "192.168.0.40" }));
    expect(done.status).toBe(200);
    expect(tv.get("notflix_session")).toBeTruthy();
    // One-time: the code is used up.
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { peer: "192.168.0.40" }))).body).toMatchObject({ code: "expired_token" });

    // The TV talks to the server directly (LAN): no proxy identity, just its own session.
    const me = await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { jar: tv, peer: "192.168.0.40" });
    expect(me.body.user).toMatchObject({ id: ownerId, role: "user", auth: "device", identityVerified: true, canManageProfiles: false });
    // Viewer rules apply on the TV too.
    const create = await call<{ profile: Record<string, unknown> }>(routes.profiles.POST, "/api/user/profiles", POST({ action: "create", name: "TV room", sourceQuality: "1080p" }, { jar: tv, peer: "192.168.0.40" }));
    expect(create.body.profile).toMatchObject({ sourceQuality: "1080p" });
    expect((await call(routes.profiles.POST, "/api/user/profiles", POST({ action: "delete", profileId: profileNamed("TV room").id }, { jar: tv, peer: "192.168.0.40" }))).body).toMatchObject({ code: "admin_only" });

    // An administrator sees the device and can remove it; the TV is signed out.
    const list = await call<{ devices: Array<{ id: string; deviceName: string; approvedBy: string }> }>(routes.devices.GET, "/api/auth/devices", { identity: ADMIN });
    const device = list.body.devices.find((d) => d.deviceName === "Living room TV")!;
    expect(device).toMatchObject({ approvedBy: "sam" });
    expect((await call(routes.devices.GET, "/api/auth/devices", { identity: VIEWER })).status).toBe(403);
    expect((await call(routes.devices.DELETE, `/api/auth/devices?id=${device.id}`, { method: "DELETE", identity: ADMIN })).status).toBe(200);
    expect((await call(routes.me.GET, "/api/auth/me", { jar: tv, peer: "192.168.0.40" })).status).toBe(401);
  });

  it("does nothing when the person declines, and a device that signs out gives up its access", async () => {
    const declined = await startCode("Bedroom TV");
    await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: declined.userCode, approve: false }, { identity: ADMIN }));
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: declined.deviceCode }))).body).toMatchObject({ code: "access_denied" });

    const phone: Jar = new Map();
    const code = await startCode("Pixel");
    await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: code.userCode.toLowerCase().replace("-", ""), approve: true }, { identity: ADMIN }));
    await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: phone }));
    expect((await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { jar: phone })).body.user).toMatchObject({ role: "admin", auth: "device" });
    const session = phone.get("notflix_session")!;
    await call(routes.logout.POST, "/api/auth/logout", POST({}, { jar: phone }));
    // The old cookie no longer works even if it was kept.
    expect((await call(routes.me.GET, "/api/auth/me", { jar: new Map([["notflix_session", session]]) })).status).toBe(401);
  });

  it("rejects unknown codes and is unavailable when authentik sign-in is off", async () => {
    expect((await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: "BCDF-GHJK", approve: true }, { identity: ADMIN }))).status).toBe(404);
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: "x".repeat(43) }))).body).toMatchObject({ code: "expired_token" });
    runtime.updateConfig((c) => {
      c.authentik.enabled = false;
    });
    expect((await call(routes.start.POST, "/api/auth/device/start", POST({ deviceName: "TV" }))).status).toBe(404);
    enableAuthentik();
  });

  it("signs an authentik browser out of authentik too", async () => {
    const res = await call(routes.logout.POST, "/api/auth/logout", POST({}, { identity: VIEWER }));
    expect(res.body).toMatchObject({ signOutUrl: "/outpost.goauthentik.io/sign_out" });
  });
});

describe("provider signed with a certificate (JWKS, no shared secret)", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const JWKS_URL = "http://127.0.0.1:9000/application/o/notflix/jwks/";
  let jwksFetches = 0;

  function signed(claims: Record<string, unknown>, alg: "RS256" | "ES256", key: KeyObject, kid: string) {
    const head = b64({ alg, typ: "JWT", kid });
    const body = b64({ exp: Math.floor(Date.now() / 1000) + 600, ...claims });
    const sig = signData("sha256", Buffer.from(`${head}.${body}`), alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key);
    return `${head}.${body}.${sig.toString("base64url")}`;
  }

  beforeAll(() => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url) !== JWKS_URL) throw new Error(`unexpected fetch ${url}`);
      jwksFetches++;
      return new Response(
        JSON.stringify({
          keys: [
            { ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa-1", use: "sig", alg: "RS256" },
            { ...ec.publicKey.export({ format: "jwk" }), kid: "ec-1", use: "sig", alg: "ES256" },
          ],
        }),
        { headers: { "content-type": "application/json" } }
      );
    });
    runtime.saveSecrets({ authentikJwtSecret: "" });
    enableAuthentik({ jwksUrl: JWKS_URL });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    runtime.saveSecrets({ authentikJwtSecret: SECRET });
    enableAuthentik({ jwksUrl: "" });
  });

  it("accepts RS256 and ES256 tokens signed by the provider's keys", async () => {
    const r = await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { identity: signed(VIEWER, "RS256", rsa.privateKey, "rsa-1") });
    expect(r.body.user).toMatchObject({ auth: "authentik", role: "user" });
    const e = await call<{ user: Record<string, unknown> }>(routes.me.GET, "/api/auth/me", { identity: signed(ADMIN, "ES256", ec.privateKey, "ec-1") });
    expect(e.body.user).toMatchObject({ auth: "authentik", role: "admin" });
    expect(jwksFetches).toBe(1);
  });

  it("refuses other keys, HS256 without a secret, and algorithm confusion", async () => {
    expect((await call(routes.me.GET, "/api/auth/me", { identity: signed(ADMIN, "RS256", stranger.privateKey, "rsa-1") })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: signed(ADMIN, "RS256", stranger.privateKey, "unknown-kid") })).status).toBe(401);
    // HS256 "signed" with the public key as the secret must not pass.
    const pem = rsa.publicKey.export({ format: "pem", type: "spki" }).toString();
    expect((await call(routes.me.GET, "/api/auth/me", { identity: jwt(ADMIN, { secret: pem }) })).status).toBe(401);
    expect((await call(routes.me.GET, "/api/auth/me", { identity: jwt(ADMIN) })).status).toBe(401);
    // An expired certificate-signed token.
    expect((await call(routes.me.GET, "/api/auth/me", { identity: signed({ ...ADMIN, exp: Math.floor(Date.now() / 1000) - 3600 }, "RS256", rsa.privateKey, "rsa-1") })).status).toBe(401);
  });
});

describe("authentik as the only sign-in, and an authentik owner", () => {
  const OWNER = { sub: "sub-owner-7", preferred_username: "owner.person", email: "owner@example.test", name: "Owner", groups: ["notflix-viewers"] };
  const passwordOff = (off: boolean) => runtime.updateConfig((c) => void (c.accounts.passwordSignIn = !off));

  it("makes only explicitly listed people the owner; administrators and groups never are", async () => {
    const alerts = await import("@/app/api/config/alerts/route");
    enableAuthentik({ ownerUsers: [] });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: OWNER })).body).toMatchObject({ user: { role: "user" } });
    expect((await call(alerts.GET, "/api/config/alerts", { identity: ADMIN })).status).toBe(403);
    // Listed by user id: owner, so owner-only settings open without the Notflix password.
    enableAuthentik({ ownerUsers: ["SUB-OWNER-7"] });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: OWNER })).body).toMatchObject({ user: { role: "owner", isAdmin: true, canManageProfiles: true } });
    expect((await call(alerts.GET, "/api/config/alerts", { identity: OWNER })).status).toBe(200);
    // Listing a group name does nothing; an administrator stays an administrator.
    enableAuthentik({ ownerUsers: ["notflix-admins"] });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: ADMIN })).body).toMatchObject({ user: { role: "admin" } });
    expect((await call(alerts.GET, "/api/config/alerts", { identity: ADMIN })).status).toBe(403);
    // By email; the plain headers alone still mean nothing.
    enableAuthentik({ ownerUsers: ["owner@example.test"] });
    expect((await call(routes.me.GET, "/api/auth/me", { identity: OWNER })).body).toMatchObject({ user: { role: "owner" } });
    expect((await call(alerts.GET, "/api/config/alerts", { extraHeaders: { "x-authentik-email": "owner@example.test", "x-authentik-uid": "sub-owner-7" } })).status).toBe(401);
    // A valid owner token from a peer that is not the trusted proxy is ignored.
    expect((await call(alerts.GET, "/api/config/alerts", { identity: OWNER, peer: "100.100.10.10" })).status).toBe(401);
  });

  it("an app the owner links gets administrator rights, never the owner's", async () => {
    enableAuthentik({ ownerUsers: ["owner@example.test"] });
    const tv: Jar = new Map();
    const code = (await call<{ deviceCode: string; userCode: string }>(routes.start.POST, "/api/auth/device/start", POST({ deviceName: "Den TV", platform: "android-tv" }, { peer: "192.168.0.41" }))).body;
    expect((await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: code.userCode, approve: true }, { identity: OWNER }))).status).toBe(200);
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: tv, peer: "192.168.0.41" }))).status).toBe(200);
    expect((await call(routes.me.GET, "/api/auth/me", { jar: tv, peer: "192.168.0.41" })).body).toMatchObject({ user: { role: "admin", auth: "device" } });
  });

  it("with Notflix's own sign-in off: no password form, sign-in, sign-up or password session; authentik and linked apps work", async () => {
    enableAuthentik({ ownerUsers: [] });
    const status = await import("@/app/api/setup/status/route");
    const signup = await import("@/app/api/auth/signup/route");
    const password = await import("@/app/api/auth/password/route");
    // An app linked through authentik before the switch keeps working.
    const tv: Jar = new Map();
    const code = (await call<{ deviceCode: string; userCode: string }>(routes.start.POST, "/api/auth/device/start", POST({ deviceName: "Phone", platform: "android" }, { peer: "100.64.0.7" }))).body;
    await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: code.userCode, approve: true }, { identity: VIEWER }));
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: code.deviceCode }, { jar: tv, peer: "100.64.0.7" }))).status).toBe(200);
    // And one approved with a Notflix password session.
    const pwTv: Jar = new Map();
    const pwCode = (await call<{ deviceCode: string; userCode: string }>(routes.start.POST, "/api/auth/device/start", POST({ deviceName: "Old TV", platform: "android-tv" }, { peer: "192.168.0.42" }))).body;
    expect((await call(routes.approve.POST, "/api/auth/device/approve", POST({ code: pwCode.userCode, approve: true }, { jar: ownerJar }))).status).toBe(200);
    expect((await call(routes.token.POST, "/api/auth/device/token", POST({ deviceCode: pwCode.deviceCode }, { jar: pwTv, peer: "192.168.0.42" }))).status).toBe(200);

    passwordOff(true);
    try {
      expect((await call(routes.health.GET, "/api/health")).body).toMatchObject({ auth: ["device"] });
      expect((await call(status.GET, "/api/setup/status")).body).toMatchObject({ passwordSignIn: false, signupOpen: false, signInUrl: "https://notflix.example.test" });
      const login = await call(routes.login.POST, "/api/auth/login", POST({ name: "alex", password: "owner-password-1" }, { jar: new Map() }));
      expect(login).toMatchObject({ status: 403, body: { code: "password_sign_in_off" } });
      expect((await call(signup.POST, "/api/auth/signup", POST({ name: "newbie", password: "a-long-password-1" }))).body).toMatchObject({ code: "password_sign_in_off" });
      expect((await call(password.POST, "/api/auth/password", POST({ current: "owner-password-1", next: "another-password-2" }, { jar: ownerJar }))).status).toBe(403);
      // The existing password cookie and the password-approved app no longer sign anyone in.
      expect((await call(routes.me.GET, "/api/auth/me", { jar: new Map(ownerJar) })).status).toBe(401);
      expect((await call(routes.me.GET, "/api/auth/me", { jar: pwTv, peer: "192.168.0.42" })).status).toBe(401);
      const pageReq = request("/profiles", { jar: new Map(ownerJar) });
      expect((await proxy(pageReq)).headers.get("location")).toContain("/?next=%2Fprofiles");
      expect((await proxy(request("/signup"))).headers.get("location")).toBe("http://localhost:8420/");
      // authentik: straight on to the profile picker; the authentik-linked app still plays.
      expect((await proxy(request("/", { identity: VIEWER }))).headers.get("location")).toBe("http://localhost:8420/profiles");
      expect((await call(routes.me.GET, "/api/auth/me", { identity: VIEWER })).status).toBe(200);
      expect((await call(routes.me.GET, "/api/auth/me", { jar: tv, peer: "100.64.0.7" })).body).toMatchObject({ user: { auth: "device", identityVerified: true } });
      // Without authentik in front (LAN / VPN address) there is still no way in without an identity.
      expect((await call(routes.me.GET, "/api/auth/me", { peer: "192.168.0.50", extraHeaders: { "x-authentik-username": "alex" } })).status).toBe(401);
    } finally {
      passwordOff(false);
    }
    // Turning it back on restores the password sign-in (sessions were never deleted).
    expect((await call(routes.me.GET, "/api/auth/me", { jar: new Map(ownerJar) })).status).toBe(200);
  });
});
