import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "crypto";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { getDataPath } from "./data-path";
import {
  PROFILE_COOKIE,
  SESSION_COOKIE,
  clearedSessionCookie,
  createSessionToken,
  parseProfileToken,
  parseSessionToken,
  sessionCookieOptions,
} from "./session";
import { getUserById, isAdminRole, ownerAccount, readUserState, roleOf, type AccountRole, type UserAccount, type UserState } from "./users";
import { identityFromHeaders, type ProxyIdentity } from "./proxy-identity";
import { getGrant, touchGrant, type DeviceGrant } from "./device-auth";
import { serverConfig } from "./install/runtime";
import { profileMaturity, strictestLevel, type MaturityLevel } from "./maturity";
import type { UserProfile } from "./types";

export { SESSION_COOKIE, clearedSessionCookie, createSessionToken, parseSessionToken, sessionCookieOptions };

/**
 * scrypt with OWASP's recommended cost (N=2^17, r=8, p=1: ~128 MiB, a few hundred ms). Hashes are
 * self-describing (`scrypt$N,r,p$salt$hash`) so parameters can be raised later; the original
 * `salt:hash` format (N=2^14) still verifies. Runs on the libuv thread pool, never blocking the
 * event loop that relays video.
 */
export const SCRYPT_PARAMS = { N: 2 ** 17, r: 8, p: 1 } as const;

function scrypt(password: string, salt: Buffer | string, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)))
  );
}

const maxmem = (N: number, r: number) => 256 * N * r + 32 * 1024 * 1024;

export async function hashPassword(password: string): Promise<string> {
  const { N, r, p } = SCRYPT_PARAMS;
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize("NFKC"), salt, 32, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N},${r},${p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    if (stored.startsWith("scrypt$")) {
      const [, params, saltB64, hashB64] = stored.split("$");
      const [N, r, p] = params.split(",").map(Number);
      if (![N, r, p].every(Number.isInteger) || N > 2 ** 20 || r > 32 || p > 16) return false;
      const expected = Buffer.from(hashB64, "base64url");
      const test = await scrypt(password.normalize("NFKC"), Buffer.from(saltB64, "base64url"), expected.length, { N, r, p, maxmem: maxmem(N, r) });
      return expected.length > 0 && timingSafeEqual(expected, test);
    }
    // Legacy format from earlier builds: hex salt (used as a string) and a 64-byte hex hash.
    const [salt, hash] = stored.split(":");
    if (!salt || !hash) return false;
    const expected = Buffer.from(hash, "hex");
    const test = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
    return expected.length === test.length && timingSafeEqual(expected, test);
  } catch {
    return false;
  }
}

/** Whether a stored hash uses weaker parameters than today's and should be re-hashed on sign-in. */
export function needsRehash(stored: string): boolean {
  if (!stored.startsWith("scrypt$")) return true;
  const [N, r, p] = stored.split("$")[1].split(",").map(Number);
  return N < SCRYPT_PARAMS.N || r < SCRYPT_PARAMS.r || p < SCRYPT_PARAMS.p;
}

/**
 * How this request is signed in:
 *  - password: the Notflix sign-in form (cookie session), as before;
 *  - authentik: a verified identity from the authentik forward-auth proxy (lib/proxy-identity.ts);
 *  - device: an app linked through device sign-in (lib/device-auth.ts), with the approver's role.
 */
export type SessionAuth =
  | { kind: "password" }
  | { kind: "authentik"; identity: ProxyIdentity }
  | { kind: "device"; grant: DeviceGrant; exp: number };

interface SessionContext {
  user: UserAccount;
  role: AccountRole;
  auth: SessionAuth;
}

/**
 * The Notflix account approved authentik viewers use: `authentik.accountId` when it exists, else the
 * owner's account (a household shares one account and picks profiles inside it).
 */
export function authentikAccount(): UserAccount | null {
  const id = serverConfig().authentik.accountId;
  return (id ? getUserById(id) : null) ?? ownerAccount();
}

/**
 * Role an authentik identity gets: the owner only when listed in `ownerUsers` and the household
 * account is the owner's; administrator only when explicitly listed; otherwise a viewer.
 */
export function authentikRole(identity: ProxyIdentity, account: UserAccount | null = authentikAccount()): AccountRole {
  if (identity.owner && account && roleOf(account) === "owner") return "owner";
  return identity.admin ? "admin" : "user";
}

/**
 * Notflix's own username/password sign-in. On by default; a server where authentik is the only
 * sign-in turns it off (`accounts.passwordSignIn`), and then password sessions, password-approved
 * devices and the sign-in, sign-up and password routes are refused.
 */
export function passwordSignInEnabled(): boolean {
  return serverConfig().accounts.passwordSignIn !== false;
}

/**
 * The signed-in account for this request. A verified authentik identity wins (the proxy vouches for
 * every request it forwards). Otherwise the cookie: a device grant must exist and not be revoked; a
 * password session must still match the account's session version (a password change revokes it).
 */
async function sessionContext(): Promise<SessionContext | null> {
  const identity = await identityFromHeaders(await headers());
  if (identity) {
    const user = authentikAccount();
    return user ? { user, role: authentikRole(identity, user), auth: { kind: "authentik", identity } } : null;
  }
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const parsed = await parseSessionToken(token);
  if (!parsed) return null;
  const user = getUserById(parsed.userId);
  if (!user) return null;
  if (parsed.grant) {
    const grant = getGrant(parsed.grant);
    if (!grant || grant.revokedAt || grant.userId !== user.id) return null;
    if (grant.via === "password" && !passwordSignInEnabled()) return null;
    touchGrant(grant.id);
    // Never more than the account itself has.
    const role = roleOf(user) === "user" ? "user" : grant.role;
    return { user, role, auth: { kind: "device", grant, exp: parsed.exp } };
  }
  if ((user.sessionVersion ?? 0) !== parsed.version) return null;
  if (!passwordSignInEnabled()) return null;
  return { user, role: roleOf(user), auth: { kind: "password" } };
}

export async function getSessionUserId(): Promise<string | null> {
  return (await sessionContext())?.user.id ?? null;
}

/** Session user that still exists in the account store (a valid signature alone is not enough). */
export async function getSessionUser(): Promise<{ id: string; name: string; role: AccountRole } | null> {
  const ctx = await sessionContext();
  return ctx ? { id: ctx.user.id, name: ctx.user.name, role: ctx.role } : null;
}

/** Whether the person is identified by authentik (now, or when they approved this device). */
export function identityVerified(auth: SessionAuth): boolean {
  return auth.kind === "authentik" || (auth.kind === "device" && auth.grant.via === "authentik");
}

export interface Viewer {
  user: UserAccount;
  role: AccountRole;
  auth: SessionAuth;
  state: UserState;
  /** The profile this browser selected (server-verified via the signed profile cookie), if any. */
  profile: UserProfile | null;
  /**
   * Maturity level that applies to this request. Without a selected profile the strictest level of
   * the account's profiles applies, so clearing the profile cookie cannot widen what a kid sees.
   */
  maturity: MaturityLevel;
}

export async function getViewer(): Promise<Viewer | null> {
  const ctx = await sessionContext();
  if (!ctx) return null;
  const { user } = ctx;
  const state = readUserState(user.id);
  const cookieStore = await cookies();
  const token = cookieStore.get(PROFILE_COOKIE)?.value;
  const profileId = token ? await parseProfileToken(token, user.id) : null;
  const profile = profileId ? state.profiles.find((p) => p.id === profileId) ?? null : null;
  const maturity = profile ? profileMaturity(profile) : strictestLevel(state.profiles.map(profileMaturity));
  return { user, role: ctx.role, auth: ctx.auth, state, profile, maturity };
}

/** Answer of the password routes where authentik is the only sign-in. */
export const PASSWORD_SIGN_IN_OFF = {
  error: "This Notflix server signs in through authentik. Open it at its usual web address.",
  code: "password_sign_in_off",
} as const;

const UNAUTHORIZED = () => NextResponse.json({ error: "Sign in required" }, { status: 401 });

/** For route handlers: `const v = await requireViewer(); if (v instanceof NextResponse) return v;` */
export async function requireViewer(): Promise<Viewer | NextResponse> {
  return (await getViewer()) ?? UNAUTHORIZED();
}

/** Owner or administrator only (server settings, provider credentials, engine configuration). */
export async function requireAdmin(): Promise<Viewer | NextResponse> {
  const viewer = await getViewer();
  if (!viewer) return UNAUTHORIZED();
  if (!isAdminRole(viewer.role)) {
    return NextResponse.json(
      { error: "Only the server owner or an administrator can change server settings.", code: "forbidden" },
      { status: 403 }
    );
  }
  return viewer;
}

export function usersFilePath(): string {
  return `${getDataPath()}/users.json`;
}

/**
 * Legacy playback routes (pre-engine) cannot check a title's rating, so restricted profiles may not
 * use them; the current player goes through /api/playback/start, which does check.
 */
export async function refuseRestrictedProfile(): Promise<NextResponse | null> {
  const viewer = await getViewer();
  if (!viewer || viewer.maturity === "all") return null;
  return NextResponse.json({ error: "This isn't available on this profile.", code: "maturity_restricted" }, { status: 403 });
}
